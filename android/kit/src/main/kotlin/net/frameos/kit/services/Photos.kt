package net.frameos.kit.services

import net.frameos.kit.core.ApiError
import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.array
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.mcpTool
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame

// The library, through the one HTTP contract both planes serve
// (docs/photos.md; `/api/photos/...`, project-scoped on a backend).

/** A photo or an album (folder) in the library (docs/photos.md "Entry"; the same shape on both planes). */
data class PhotoEntry(val raw: Map<String, JsonValue>) {
    val path: String get() = raw["path"].string.orEmpty()
    val name: String get() = raw["name"].string ?: path
    val isFolder: Boolean get() = raw["kind"].string == "folder"
    val size: Int get() = raw["size"].int ?: 0
    val mtime: Double get() = raw["mtime"].double ?: 0.0
    val width: Int? get() = raw["width"].int
    val height: Int? get() = raw["height"].int
    val contentType: String? get() = raw["content_type"].string
    val items: Int get() = raw["items"].int ?: 0
    val files: Int get() = raw["files"].int ?: 0
    val cover: String? get() = raw["cover"].string

    /** The color profile, null when there is none. */
    val colors: JsonValue? get() = raw["colors"].nonNull
    val hasLocation: Boolean get() = raw["location"].nonNull != null
    val isBlocked: Boolean get() = raw["status"].string == "blocked"

    /** The SPA's thumbnail cache key (`v=<mtime>-<size>`). */
    val version: String get() = "${mtime.toLong()}-$size"
}

data class PhotoShare(val raw: Map<String, JsonValue>) {
    val token: String get() = raw["token"].string.orEmpty()
    val path: String get() = raw["path"].string.orEmpty()
    val frameId: String? get() = raw["frame_id"].string
    val name: String? get() = raw["name"].string
    val url: String get() = raw["url"].string.orEmpty()
    val lastUsedAt: Double? get() = raw["last_used_at"].double
}

data class PhotosStatus(
    val ready: Boolean,
    val message: String?,
    val usedBytes: Double,
    val quotaBytes: Double?,
    val maxUploadBytes: Double?,
    val accepts: List<String>,
)

/** The order and fit of an album scene (`POST /api/photos/scene`). */
data class AlbumOptions(
    val seconds: Double = 3600.0, val order: String = "random", val fit: String = "cover", val name: String? = null,
)

suspend fun FrameOsService.photosStatus(): PhotosStatus {
    val answer = client.get("/api/photos/status")
    return PhotosStatus(
        ready = answer["ready"].bool == true,
        message = answer["message"].string,
        usedBytes = answer["used_bytes"].double ?: 0.0,
        quotaBytes = answer["quota_bytes"].double,
        maxUploadBytes = answer["max_upload_bytes"].double,
        accepts = answer["accepts"].array?.mapNotNull { it.string } ?: listOf("image/jpeg", "image/png", "image/gif", "image/webp"),
    )
}

suspend fun FrameOsService.photos(folder: String): List<PhotoEntry> =
    client.get("/api/photos/files", mapOf("path" to folder))["entries"].items.mapNotNull { it.obj }.map(::PhotoEntry)

suspend fun FrameOsService.photoThumbnail(path: String, version: String): ByteArray =
    client.bytes("/api/photos/thumb", mapOf("path" to path, "v" to version)).bytes

suspend fun FrameOsService.photoFile(path: String): ByteArray =
    client.bytes("/api/photos/file", mapOf("path" to path), timeoutSeconds = 120).bytes

/**
 * Upload one photo, byte for byte, in ≤ 4 MiB chunks. Answers the path it is
 * stored under: a name already taken becomes `name (2).jpg`.
 */
suspend fun FrameOsService.uploadPhoto(
    folder: String, filename: String, data: ByteArray, progress: (Double) -> Unit = {},
): String {
    suspend fun upload() = uploadChunks(
        "/api/photos/upload", mapOf("path" to folder, "filename" to filename), data, 4 * 1024 * 1024, numbered = false,
        progress = progress,
    )
    val last = try {
        upload()
    } catch (error: ApiError) {
        // A chunk the plane lost: once more from the start, under a new id.
        if (error.status != 409 || error.code == "exists") throw error
        upload()
    }
    return last["entry"]["path"].string ?: if (folder.isEmpty()) filename else "$folder/$filename"
}

suspend fun FrameOsService.createAlbum(path: String): PhotoEntry =
    PhotoEntry(client.post("/api/photos/folders", jsonObject("path" to path))["entry"].obj.orEmpty())

suspend fun FrameOsService.renamePhoto(path: String, name: String) {
    client.post("/api/photos/rename", jsonObject("path" to path, "name" to name))
}

suspend fun FrameOsService.movePhotos(paths: List<String>, folder: String) {
    client.post("/api/photos/move", jsonObject("paths" to paths, "to" to folder))
}

suspend fun FrameOsService.deletePhotos(paths: List<String>) {
    client.post("/api/photos/delete", jsonObject("paths" to paths))
}

/** The color profile (docs/asset-color-profiles.md); null removes it. */
suspend fun FrameOsService.setPhotoColors(path: String, colors: JsonValue?) {
    client.post("/api/photos/colors", jsonObject("path" to path, "colors" to colors))
}

/** Remove the location, or every piece of metadata, when the owner asks. */
suspend fun FrameOsService.removePhotoMetadata(paths: List<String>, everything: Boolean) {
    client.post("/api/photos/metadata", jsonObject("paths" to paths, "remove" to if (everything) "all" else "location"))
}

suspend fun FrameOsService.photoMetadata(path: String): JsonValue =
    client.get("/api/photos/metadata", mapOf("path" to path))["metadata"] ?: JsonValue.Null

suspend fun FrameOsService.photoShares(): List<PhotoShare> =
    client.get("/api/photos/shares")["shares"].items.mapNotNull { it.obj }.map(::PhotoShare)

suspend fun FrameOsService.createShare(path: String, name: String? = null): PhotoShare {
    val body = if (name.isNullOrEmpty()) jsonObject("path" to path) else jsonObject("path" to path, "name" to name)
    return PhotoShare(client.post("/api/photos/shares", body)["share"].obj.orEmpty())
}

suspend fun FrameOsService.deleteShare(share: PhotoShare) {
    client.call("DELETE", "/api/photos/shares/${ApiPaths.segment(share.token)}")
}

/** An absolute link for a share (a backend's `url` is relative). */
fun FrameOsService.shareUrl(share: PhotoShare): String =
    if (share.url.startsWith("http")) share.url else account.baseUrl.toString().trimEnd('/') + share.url

/**
 * Play an album on a frame: the frame's own share link and the album scene,
 * built by the plane (`POST /api/photos/scene`, the scene
 * docs/photo-album-scene.json pins), then installed. Cloud: saved as a private
 * scene and added in one push; backend: the backend's own
 * `photo_album_install` (the scene installed with its ids kept).
 */
suspend fun FrameOsService.installAlbum(path: String, frame: Frame, options: AlbumOptions, activate: Boolean): ActionOutcome {
    val album = buildMap {
        put("path", JsonValue.Str(path))
        put("seconds", JsonValue.Num(options.seconds))
        put("order", JsonValue.Str(options.order))
        put("fit", JsonValue.Str(options.fit))
        options.name?.ifEmpty { null }?.let { put("name", JsonValue.Str(it)) }
    }
    if (kind == PlaneKind.BACKEND) {
        client.mcpTool("photo_album_install", album + backendFrameArguments(frame) + ("activate" to JsonValue.Bool(activate)))
        return ActionOutcome.done("The album is on the frame and deploying.")
    }
    val scene = client.post("/api/photos/scene", jsonObject(album + ("frame_id" to JsonValue.Str(frame.id))))["scene"]
        ?: throw ApiError(0, "The album scene was not built.")
    val storeId = createStoreScene(scene["name"].string ?: options.name ?: path, listOf(scene))
        ?: throw ApiError(0, "The album scene could not be saved.")
    client.post(framePath(frame, "/scenes/add"), jsonObject("scene_id" to storeId, "activate" to activate))
    return ActionOutcome.queued("The album is on the frame's list. It shows when the frame next checks in.")
}
