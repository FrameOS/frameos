package net.frameos.kit.services

import java.util.UUID
import kotlinx.coroutines.delay
import net.frameos.kit.contracts.NaturalOrder
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

/**
 * A file or folder on the frame (the Assets panel). [path] is relative to the
 * frame's assets folder on both planes.
 */
data class AssetEntry(val path: String, val size: Int, val mtime: Double?, val isDir: Boolean) {
    val name: String get() = path.substringAfterLast('/')
    val isImage: Boolean
        get() = name.substringAfterLast('.', "").lowercase() in
            setOf("png", "jpg", "jpeg", "gif", "webp", "bmp", "heic", "avif", "svg")
}

data class AssetListing(
    val entries: List<AssetEntry>,
    /** The plane is asking the frame: list again after [retryAfter] seconds. */
    val refreshing: Boolean,
    val retryAfter: Double?,
    /** ESP32: false when no SD card is in. */
    val mounted: Boolean?,
)

/**
 * A backend lists absolute paths; the routes take ones relative to the frame's
 * assets folder (`assets_path`; the SPA's assetPathKey).
 */
internal fun relativeAssetPath(path: String, frame: Frame): String {
    val root = (frame["assets_path"].string ?: "/srv/assets").removeSuffix("/")
    return if (path == root) "" else path.removePrefix("$root/").removePrefix("/")
}

/** One folder's direct children (`""` = the top), folders first. */
suspend fun FrameOsService.assets(frame: Frame, folder: String, refresh: Boolean = false): AssetListing {
    val query = mapOf("folder" to folder, "refresh" to if (refresh) "1" else null)
    return assetListing(client.get(framePath(frame, "/assets"), query, timeoutSeconds = 45), frame, folder)
}

internal fun assetListing(answer: JsonValue, frame: Frame, folder: String): AssetListing {
    val prefix = if (folder.isEmpty()) "" else "$folder/"
    val entries = LinkedHashMap<String, AssetEntry>()
    for (item in answer["assets"].items) {
        val path = relativeAssetPath(item["path"].string ?: continue, frame)
        if (!path.startsWith(prefix) || path == folder) continue
        val rest = path.removePrefix(prefix)
        // A whole-tree answer: keep this folder's children, folders from deeper paths.
        val entry = if ('/' in rest) {
            AssetEntry(prefix + rest.substringBefore('/'), 0, null, isDir = true)
        } else {
            AssetEntry(path, item["size"].int ?: 0, item["mtime"].double, item["is_dir"].bool == true)
        }
        entries.putIfAbsent(entry.path, entry)
    }
    return AssetListing(
        entries.values.sortedWith(compareByDescending<AssetEntry> { it.isDir }.thenBy(NaturalOrder) { it.name }),
        refreshing = answer["cache"]["refreshing"].bool == true,
        retryAfter = answer["cache"]["retry_after"].double,
        mounted = answer["storage"]["mounted"].bool ?: answer["mounted"].bool,
    )
}

/** The file's bytes ([thumb]: a small preview of an image). */
suspend fun FrameOsService.assetData(frame: Frame, path: String, thumb: Boolean = false): ByteArray = client.bytes(
    framePath(frame, "/asset"),
    mapOf("path" to path, "thumb" to if (thumb) "1" else null, "mode" to if (thumb) null else "image"),
).bytes

/**
 * Upload into [folder], in chunks the frame takes one at a time (the SPA's
 * assetsLogic: 256 KiB on an ESP32, larger on Linux). A chunk the plane lost
 * (`409 chunk_gap`) restarts the upload once with a new id.
 */
suspend fun FrameOsService.uploadAsset(
    frame: Frame, folder: String, filename: String, data: ByteArray, progress: (Double) -> Unit = {},
) {
    val chunkSize = if (frame.isEmbedded) 256 * 1024 else if (kind == PlaneKind.CLOUD) 1024 * 1024 else 512 * 1024
    suspend fun upload() = uploadChunks(
        framePath(frame, "/assets/upload"), mapOf("filename" to filename, "path" to folder.ifEmpty { null }),
        data, chunkSize, numbered = true, progress = progress,
    )
    try {
        upload()
    } catch (error: ApiError) {
        if (error.status != 409) throw error
        upload()
    }
}

private const val CHUNK_RETRIES = 2
private const val PENDING_BUDGET_MS = 600_000L

/**
 * The chunked upload both planes speak (assets and photos): raw bytes,
 * `upload_id`, `offset`, `complete`. A failed chunk is retried twice. A 504 is
 * the plane saying the frame has not acked the chunk YET (the cloud keeps its
 * command queued, and asking again waits for that same command): it is asked
 * about again for up to ten minutes without spending a retry, as the SPA's
 * uploadFileInChunks does. An ESP32 writing a photo to its card took longer
 * than two retries' worth of 30 s waits (2026-11-28). Returns the plane's
 * answer to the last chunk (the stored entry).
 */
internal suspend fun FrameOsService.uploadChunks(
    path: String, base: Map<String, String?>, data: ByteArray, chunkSize: Int, numbered: Boolean, progress: (Double) -> Unit,
): JsonValue {
    val uploadId = UUID.randomUUID().toString().replace("-", "")
    var offset = 0
    var index = 0
    while (true) {
        val end = minOf(offset + chunkSize, data.size)
        val query = base + mapOf(
            "upload_id" to uploadId, "offset" to offset.toString(), "complete" to if (end >= data.size) "1" else "0",
            "chunk_index" to if (numbered) index.toString() else null,
        )
        val answer = uploadChunk(path, query, data.copyOfRange(offset, end))
        offset = end
        index++
        progress(if (data.isEmpty()) 1.0 else offset.toDouble() / data.size)
        if (offset >= data.size) return answer
    }
}

private suspend fun FrameOsService.uploadChunk(path: String, query: Map<String, String?>, chunk: ByteArray): JsonValue {
    val started = System.nanoTime()
    var tries = 0
    while (true) {
        try {
            return client.call("POST", path, query, ApiClient.Body.Bytes(chunk, "application/octet-stream"), timeoutSeconds = 120)
        } catch (error: ApiError) {
            if (error.status == 504 && (System.nanoTime() - started) / 1_000_000 < PENDING_BUDGET_MS) {
                delay(1000)
                continue
            }
            // Refused for good: what is wrong with the request, not with the way there.
            if (error.status in 1..499 && error.status != 409) throw error
            if (++tries > CHUNK_RETRIES) throw error
        }
    }
}

suspend fun FrameOsService.createAssetFolder(frame: Frame, path: String) = assetAction(frame, "mkdir", mapOf("path" to path))

suspend fun FrameOsService.renameAsset(frame: Frame, from: String, to: String) =
    assetAction(frame, "rename", mapOf("src" to from, "dst" to to))

suspend fun FrameOsService.deleteAsset(frame: Frame, path: String) = assetAction(frame, "delete", mapOf("path" to path))

private suspend fun FrameOsService.assetAction(frame: Frame, action: String, fields: Map<String, String>) {
    client.call("POST", framePath(frame, "/assets/$action"), body = ApiClient.Body.Form(fields), timeoutSeconds = 45)
}
