package net.frameos.kit.services

import net.frameos.kit.contracts.SceneLayouts
import net.frameos.kit.contracts.StoreCategories
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.array
import net.frameos.kit.core.await
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.mcpTool
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.CatalogItem
import net.frameos.kit.models.CatalogPage
import net.frameos.kit.models.Frame
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request

/**
 * The services every plane's registry had from the start (repo/services.json,
 * docs/service-keys.md): what an install grants when it cannot read the scenes.
 */
val serviceSettingGroups = listOf("unsplash", "openAI", "homeAssistant", "immich", "github", "frameOS")

/**
 * What an install grants (the planes narrow it to what the scenes declare):
 * the services above and every one the scenes' own apps name in their
 * config.json `settings`: a service is any name, not only these six.
 */
internal fun declaredServiceSettingGroups(scenes: JsonValue?): List<String> {
    val sources = scenes.items.flatMap { scene ->
        scene["apps"].obj.orEmpty().values.map { it["sources"] } + scene["nodes"].items.map { it["data"]["sources"] }
    }
    val named = sources.flatMap { files ->
        val config = files["config.json"].string?.let(JsonValue::parseOrNull)
        config["settings"].items.mapNotNull { it.string }
    }
    return (serviceSettingGroups + named).distinct()
}

/**
 * One page of the catalog. Cloud: the store's browse (featured first) or the
 * account's own scenes; backend: saved scenes ([mine]) or every repository's.
 */
suspend fun FrameOsService.catalog(query: String = "", page: Int = 1, mine: Boolean = false): CatalogPage = when (kind) {
    PlaneKind.CLOUD -> if (mine) accountScenes(query) else storeScenes(query, page)
    PlaneKind.BACKEND -> {
        val items = if (mine) savedScenes() else repositoryScenes()
        CatalogPage(
            items.filter { it.name.contains(query, ignoreCase = true) || it.description.contains(query, ignoreCase = true) },
        )
    }
}

private fun storeImage(sceneId: String) = "/api/store/scenes/${ApiPaths.segment(sceneId)}/image"

private fun strings(value: JsonValue?): List<String> = value.items.mapNotNull { it.string }

private suspend fun FrameOsService.accountScenes(query: String): CatalogPage {
    val answer = client.get("/api/account/scenes", mapOf("q" to query.ifEmpty { null }))
    return CatalogPage(
        answer["scenes"].items.filter { it["status"].string != "pulled" }.mapNotNull { scene ->
            val id = scene["id"].string ?: return@mapNotNull null
            CatalogItem(
                id, CatalogItem.Source.CloudStore(id), scene["name"].string ?: "Untitled scene",
                scene["description"].string.orEmpty(), scene["category"].string,
                image = if (scene["has_preview"].bool == true) storeImage(id) else null,
                flags = strings(scene["risk_flags"]),
                group = if (scene["visibility"].string == "public") "My published scenes" else "My scenes",
            )
        },
    )
}

private suspend fun FrameOsService.storeScenes(query: String, page: Int): CatalogPage {
    val answer = client.get("/api/store/browse", mapOf("q" to query.ifEmpty { null }, "page" to page.toString()))
    val items = answer["scenes"].items.mapNotNull { scene ->
        val id = scene["id"].string ?: return@mapNotNull null
        CatalogItem(
            id, CatalogItem.Source.CloudStore(id), scene["name"].string ?: "Untitled scene",
            scene["description"].string.orEmpty(), scene["category"].string,
            author = scene["publisher"]["name"].string ?: scene["publisher"].string,
            image = if (scene["hasPreview"].bool == false) null else storeImage(id),
            flags = strings(scene["riskFlags"]),
            group = StoreCategories.shelf(scene["category"].string).title,
        )
    }
    return CatalogPage(items, answer["hasMore"].bool == true)
}

/** Saved: the project's own scenes. */
private suspend fun FrameOsService.savedScenes(): List<CatalogItem> =
    client.get("/api/templates").items.mapNotNull { template ->
        val id = template["id"].string ?: return@mapNotNull null
        CatalogItem(
            "template:$id", CatalogItem.Source.BackendTemplate(id), template["name"].string ?: "Untitled scene",
            template["description"].string.orEmpty(), image = template["image"].string, group = "Saved scenes",
        )
    }

/** Store: every repository's scenes, on the store's shelves (the SPA's Add scene drawer). */
private suspend fun FrameOsService.repositoryScenes(): List<CatalogItem> =
    client.get("/api/repositories").items.flatMap { repository ->
        val url = repository["url"].string.orEmpty()
        repository["templates"].items.map { template ->
            val name = template["name"].string ?: "Untitled scene"
            CatalogItem(
                "repo:$url:${template["id"].string ?: name}", CatalogItem.Source.BackendRepository(template, url), name,
                template["description"].string.orEmpty(), template["category"].string, template["author"].string,
                template["image"].string?.let { resolveRepositoryUrl(url, it) }, strings(template["flags"]),
                StoreCategories.shelf(template["category"].string).title,
            )
        }
    }

private val lastPathPart = Regex("""/[^/]+$""")

/** `./x` in a repository index is relative to the index (the SPA's resolveRepositoryUrl). */
internal fun resolveRepositoryUrl(repositoryUrl: String, value: String): String =
    if (value.startsWith("./")) lastPathPart.replace(repositoryUrl, "") + value.drop(1) else value

/**
 * Install a catalog scene on a frame, and show it when [activate]. Cloud:
 * `POST …/scenes/add` (one push). Backend: the backend's own
 * `frame_scene_install` (fresh ids, saved, fast deploy).
 */
suspend fun FrameOsService.install(item: CatalogItem, frame: Frame, activate: Boolean): ActionOutcome =
    when (val source = item.source) {
        is CatalogItem.Source.CloudStore -> installStoreScene(source.sceneId, frame, activate)
        is CatalogItem.Source.BackendTemplate ->
            backendInstall(frame, jsonObject("template_id" to source.templateId).entries, activate, item.image)
        is CatalogItem.Source.BackendRepository -> {
            val scenes = repositoryEntryScenes(source)
            backendInstall(frame, jsonObject("scenes" to scenes, "name" to item.name).entries, activate, item.image)
        }
    }

private suspend fun FrameOsService.installStoreScene(storeId: String, frame: Frame, activate: Boolean): ActionOutcome {
    // Installing is the owner's consent (the SPA's templatesLogic): the scene
    // gets the API keys it declares. The route grants only what the scene
    // declares (`settings_groups` ∩ declared), so naming every group grants
    // exactly that.
    val added = orNull { client.get("/api/store/scenes/${ApiPaths.segment(storeId)}/scenes.json") }
    val groups = declaredServiceSettingGroups(added)
    val body = jsonObject("scene_id" to storeId, "activate" to activate, "settings_groups" to groups).entries
    val layouts = layoutsWornBy(added.items, frame)
    val answer = client.post(
        framePath(frame, "/scenes/add"),
        jsonObject(if (layouts.isEmpty()) body else body + ("layouts" to JsonValue.Obj(layouts))),
    )
    val missing = strings(answer["declared_settings_groups"]) - strings(answer["granted_settings_groups"]).toSet()
    // Granted, but the frame is not allowed the account's keys at all (a frame
    // linked from its own screen): the SPA asks to deliver them.
    val withheld = strings(answer["keys_withheld"])
    var message = if (activate) "Installed. The frame shows it when it next checks in." else "Installed and pushed."
    if (missing.isNotEmpty()) message += " It asks for these API keys, which it was not given: ${missing.joinToString(", ")}."
    if (withheld.isNotEmpty()) {
        message += " This frame is not allowed your API keys, so it does not get ${withheld.joinToString(", ")}. " +
            "Turn on \"Scenes may use your API keys\" in its settings."
    }
    return ActionOutcome.queued(message)
}

/** A frame with an active layout has it on what joins (the SPA's layoutsWornBy). */
private suspend fun FrameOsService.layoutsWornBy(added: List<JsonValue>, frame: Frame): Map<String, JsonValue> {
    val active = orNull { installedScenes(frame) }?.let { SceneLayouts.active(it.map { scene -> scene.scene }) } ?: return emptyMap()
    return added.filter { !SceneLayouts.isLayout(it) && SceneLayouts.ref(it["layout"]) == null }
        .mapNotNull { it["id"].string }.associateWith { active }
}

/** The scenes of a catalog entry: in it, behind its `scenesUrl`, or in its zip. */
private suspend fun FrameOsService.repositoryEntryScenes(source: CatalogItem.Source.BackendRepository): JsonValue {
    val template = source.template
    template["scenes"]?.let { if (it.items.isNotEmpty()) return it }
    template["scenesUrl"].string?.ifEmpty { null }?.let { url ->
        val resolved = resolveRepositoryUrl(source.repositoryUrl, url)
        if (!resolved.startsWith("http://") && !resolved.startsWith("https://")) return client.get(resolved)
        // A public catalog (the cloud store's scenes.json): fetched as it is, without the account's credentials.
        val refusal = "The catalog did not hand out the scene."
        val address = resolved.toHttpUrlOrNull() ?: throw ApiError(0, refusal)
        val request = Request.Builder().url(address).header("User-Agent", client.host.userAgent).build()
        val answer = client.host.http.newCall(request).await(address.host)
        return JsonValue.parseOrNull(answer.text)?.takeIf { answer.status in 200..299 } ?: throw ApiError(answer.status, refusal)
    }
    template["zip"].string?.ifEmpty { null }?.let { url ->
        // The backend fetches the zip itself (SSRF-guarded) and reads it.
        val zip = resolveRepositoryUrl(source.repositoryUrl, url)
        return client.post("/api/templates", jsonObject("format" to "scenes", "url" to zip))
    }
    throw ApiError(0, "This catalog entry has no scenes to install.")
}

/** [cover]: the catalog entry's picture, copied to the new scenes. */
internal suspend fun FrameOsService.backendInstall(
    frame: Frame, source: Map<String, JsonValue>, activate: Boolean, cover: String? = null,
): ActionOutcome {
    val scenes = source["scenes"].array
    val arguments = buildMap {
        putAll(source)
        // A name is for one scene; several keep their own.
        if (scenes != null && scenes.size != 1) remove("name")
        // As on the cloud: a store scene is granted the keys it declares
        // (the tool grants only what the scenes declare among these).
        put("settings_groups", JsonValue.of(declaredServiceSettingGroups(source["scenes"])))
        // A frame with an active layout has it on what joins.
        SceneLayouts.active(frame["scenes"].items)?.let { put("layout", it) }
        putAll(backendFrameArguments(frame))
        put("activate", JsonValue.Bool(activate))
        put("deploy", JsonValue.Str("fast"))
    }
    val installed = client.mcpTool("frame_scene_install", arguments)["installed"].items.mapNotNull { it["id"].string }
    val message = if (activate) "Installed. The frame shows it after the deploy." else "Installed and deploying."
    val covered = copyCover(cover, installed, frame)
    return ActionOutcome.done(
        if (covered) message else "$message Its picture could not be copied, so the scene shows one after the frame draws it.",
    )
}

/** What every MCP tool that changes a frame of a backend is told: which frame, and that the person said so. */
internal fun FrameOsService.backendFrameArguments(frame: Frame): Map<String, JsonValue> = buildMap {
    put("confirm", JsonValue.Bool(true))
    put("frame_id", JsonValue.Num(frame.id.toDoubleOrNull() ?: 0.0))
    account.projectId?.let { put("project_id", JsonValue.Num(it.toDouble())) }
}

/** Where a new scene's picture comes from (the SPA's `templateImageSource`). */
internal sealed interface CoverSource {
    /** `POST …/scene_images/{id}/copy` with this body: the backend copies it. */
    data class Copy(val body: JsonValue) : CoverSource

    /** A picture at this path on the backend: fetched, then posted as the scene's. */
    data class Upload(val path: String) : CoverSource
}

private val bundledCover = Regex("""/api/repositories/system/[^/]+/templates/[^/]+/image""")
private val savedCover = Regex("""/api/(?:projects/\d+/)?templates/([^/]+)/image""")

/** A catalog entry's `image` as a cover source; null when it has none. */
internal fun coverSource(image: String?): CoverSource? = when {
    image.isNullOrEmpty() -> null
    // An absolute URL (a store cover) is copied only if a repository of the
    // project lists it; a bundled repository's cover is read off disk.
    image.startsWith("http://") || image.startsWith("https://") || bundledCover.matches(image) ->
        CoverSource.Copy(jsonObject("url" to image))
    else -> savedCover.matchEntire(image)?.let { CoverSource.Copy(jsonObject("template_id" to it.groupValues[1])) }
        ?: if (image.startsWith("/")) CoverSource.Upload(image) else null
}

/**
 * The scenes that get the cover: not one another new scene draws as a panel (a
 * scene node naming it), the SPA's `getScenesWithoutParents`.
 */
internal fun coverTargets(ids: List<String>, frameScenes: List<JsonValue>): List<String> {
    if (ids.size <= 1) return ids
    val drawn = frameScenes.filter { it["id"].string in ids }.flatMap { it["nodes"].items }
        .filter { it["type"].string == "scene" }.mapNotNull { it["data"]["keyword"].string }
    return ids - drawn.toSet()
}

/**
 * On a backend a scene shows a placeholder until the frame first draws it, so
 * the new scenes get the catalog entry's picture (the SPA's
 * `saveTemplateSceneImages`). The cloud serves a store scene's cover itself.
 * False when the picture could not be copied.
 */
private suspend fun FrameOsService.copyCover(image: String?, sceneIds: List<String>, frame: Frame): Boolean {
    val source = coverSource(image)
    if (kind != PlaneKind.BACKEND || source == null || sceneIds.isEmpty()) return true
    return orNull {
        val scenes = frame(frame.id)["scenes"].items
        val upload = (source as? CoverSource.Upload)?.let { client.bytes(it.path) }
        for (sceneId in coverTargets(sceneIds, scenes)) {
            val path = framePath(frame, "/scene_images/${ApiPaths.encodePath(sceneId)}")
            if (source is CoverSource.Copy) {
                client.post("$path/copy", source.body)
            } else if (upload != null) {
                client.call("POST", path, body = ApiClient.Body.Bytes(upload.bytes, upload.headers["Content-Type"] ?: "image/png"))
            }
        }
        true
    } ?: false
}
