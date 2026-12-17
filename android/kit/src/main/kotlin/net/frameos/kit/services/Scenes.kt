package net.frameos.kit.services

import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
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
import net.frameos.kit.core.jsonArray
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame
import net.frameos.kit.models.FrameStates
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.models.SceneIds

/** The store's scenes.json, cached by `scene_id@version` (a version never changes). */
private val storeScenes = ConcurrentHashMap<String, List<JsonValue>>()

/** The scenes on a frame's list, layouts among them, in the plane's order. */
suspend fun FrameOsService.installedScenes(frame: Frame): List<InstalledScene> = when (kind) {
    PlaneKind.BACKEND -> frame["scenes"].items.filter { it.obj != null }.map(::InstalledScene)
    PlaneKind.CLOUD -> coroutineScope {
        cloudRows(frame).map { row -> async { hydrateCloudRow(row) } }.awaitAll().flatten()
    }
}

internal suspend fun FrameOsService.cloudRows(frame: Frame): List<JsonValue> = client.get(framePath(frame, "/scenes"))["scenes"].items

/** One assignment row → its runtime scenes (cloudFrameScenes.ts). */
private suspend fun FrameOsService.hydrateCloudRow(row: JsonValue): List<InstalledScene> {
    val storeId = row["scene_id"].string.orEmpty()
    val held = row["assigned_version"].int ?: row["scene_version"].int
    val latest = row["latest_version"].int
    val key = "${account.origin} $storeId@$held"
    val scenes = storeScenes[key] ?: orNull {
        client.get("/api/store/scenes/${ApiPaths.segment(storeId)}/scenes.json", mapOf("version" to held?.toString()))
    }.array?.ifEmpty { null }?.also { if (held != null) storeScenes[key] = it }
        ?: listOf(
            jsonObject(
                "id" to storeId, "name" to (row["name"].string ?: row["slug"].string ?: "Untitled scene"),
                "nodes" to jsonArray(), "edges" to jsonArray(),
            ),
        )
    return scenes.map { scene ->
        val id = scene["id"].string.orEmpty()
        val worn = buildMap {
            row["event_maps"][id]?.let { put("eventMap", it) }
            row["layouts"][id]?.let { put("layout", it) }
            // Which key it gets (docs/service-keys.md): the install's, like its button map.
            row["service_keys"][id]?.takeIf { !it.obj.isNullOrEmpty() }?.let { put("keys", it) }
        }
        InstalledScene(
            scene = JsonValue.Obj(scene.obj.orEmpty() + worn), storeSceneId = storeId, heldVersion = held,
            latestVersion = latest,
            updateAvailable = row["update_available"].bool == true && (latest ?: 0) > (held ?: 0),
            packSize = scenes.size,
            declaredSettingsGroups = row["declared_settings_groups"].items.mapNotNull { it.string },
            grantedSettingsGroups = row["granted_settings_groups"].items.mapNotNull { it.string },
        )
    }
}

/** The scene the frame shows, from the row (no request). */
fun FrameOsService.activeSceneId(frame: Frame): String? = when (kind) {
    PlaneKind.BACKEND -> frame["active_scene_id"].string?.ifEmpty { null }
    PlaneKind.CLOUD -> frame["last_state"]["active_scene"].string
}

suspend fun FrameOsService.states(frame: Frame, refresh: Boolean = false): FrameStates {
    val query = mapOf("refresh" to if (refresh && kind == PlaneKind.BACKEND) "true" else null)
    val answer = client.get(framePath(frame, "/states"), query)
    return FrameStates(
        activeSceneId = answer["sceneId"].string?.ifEmpty { null }?.let(SceneIds::publicId) ?: activeSceneId(frame),
        states = answer["states"].obj.orEmpty().entries.associate { (key, value) -> SceneIds.publicId(key) to value.obj.orEmpty() },
        refreshing = answer["cache"]["refreshing"].bool == true,
        retryAfter = answer["cache"]["retry_after"].double,
    )
}

/**
 * "Activate" and the scene form's "Apply": `POST …/event/setCurrentScene
 * {sceneId, state?}` on both planes (controlLogic.setCurrentScene).
 */
suspend fun FrameOsService.activate(frame: Frame, sceneId: String, state: Map<String, JsonValue> = emptyMap()): ActionOutcome {
    val payload = buildMap {
        put("sceneId", JsonValue.Str(sceneId))
        if (state.isNotEmpty()) put("state", JsonValue.Obj(state))
    }
    val answer = client.post(framePath(frame, "/event/setCurrentScene"), jsonObject(payload))
    if (answer["type"].string == "set_scenes") {
        return ActionOutcome.queued("Pushed with the frame's scenes; it shows it when it next checks in.")
    }
    return ActionOutcome.from(answer, "Queued. The frame switches when it next checks in.")
}

/** Backend: the frame's scenes saved, then deployed. */
internal suspend fun FrameOsService.saveBackendScenes(frame: Frame, scenes: List<JsonValue>): ActionOutcome {
    client.post(framePath(frame), jsonObject("scenes" to scenes))
    return deploy(frame)
}

/**
 * Remove a scene from the frame's list and push the rest. Cloud: the scene's
 * store scene goes, with every runtime scene it brought.
 */
suspend fun FrameOsService.removeScene(frame: Frame, scene: InstalledScene): ActionOutcome = when (kind) {
    PlaneKind.BACKEND -> saveBackendScenes(frame, frame["scenes"].items.filter { it["id"].string != scene.id })
    PlaneKind.CLOUD -> {
        val storeId = scene.storeSceneId ?: throw ApiError(0, "This scene has no store scene to remove.")
        pushCloudRows(frame, cloudRows(frame).filter { it["scene_id"].string != storeId })
        ActionOutcome.queued("Removed. The frame gets the new list when it next checks in.")
    }
}

/**
 * Backend: the scene the frame starts with ("Start on boot", the SPA's scene
 * menu): `default` on that scene alone, saved, deployed.
 */
suspend fun FrameOsService.setBootScene(frame: Frame, sceneId: String): ActionOutcome =
    saveBackendScenes(
        frame,
        frame["scenes"].items.map { scene ->
            val entries = scene.obj ?: return@map scene
            val bare = entries - "default"
            JsonValue.Obj(if (entries["id"].string == sceneId) bare + ("default" to JsonValue.Bool(true)) else bare)
        },
    )

/**
 * The cloud's whole-list push (`POST …/scenes`), every row kept as the frame
 * holds it (the SPA's pushCloudFrameSceneList). [layouts]: new `layouts` for
 * the rows it names by store scene id (JSON null clears), and [serviceKeys]
 * new `service_keys` the same way.
 */
internal suspend fun FrameOsService.pushCloudRows(
    frame: Frame, rows: List<JsonValue>, activeSceneId: String? = null, layouts: Map<String, JsonValue> = emptyMap(),
    serviceKeys: Map<String, JsonValue> = emptyMap(),
) {
    val list = rows.map { row ->
        buildMap {
            put("scene_id", row["scene_id"] ?: JsonValue.Null)
            row["scene_version"].nonNull?.let { put("scene_version", it) }
            put("settings_groups", row["granted_settings_groups"] ?: jsonArray())
            // Omitted, the cloud keeps a row's button maps, layouts and key
            // choices; a new row brings its own.
            if (row["position"] == null) {
                row["event_maps"]?.let { put("event_maps", it) }
                row["layouts"]?.let { put("layouts", it) }
                row["service_keys"]?.let { put("service_keys", it) }
            }
            layouts[row["scene_id"].string]?.let { put("layouts", it) }
            serviceKeys[row["scene_id"].string]?.let { put("service_keys", it) }
        }
    }
    val body = buildMap {
        put("scenes", JsonValue.of(list))
        activeSceneId?.let { put("scene_id", JsonValue.Str(it)) }
    }
    client.post(framePath(frame, "/scenes"), jsonObject(body))
}

/** "Update to latest" (cloud): `POST …/scenes/update`, keeping what shows on screen. */
suspend fun FrameOsService.updateScene(frame: Frame, storeSceneId: String): ActionOutcome {
    val body = buildMap {
        put("scene_id", JsonValue.Str(storeSceneId))
        activeSceneId(frame)?.let { put("active_scene_id", JsonValue.Str(it)) }
    }
    val answer = client.post(framePath(frame, "/scenes/update"), jsonObject(body))
    if (answer["status"].string == "up_to_date") return ActionOutcome.done("Already the newest version.")
    return ActionOutcome.queued("Updated. The frame gets it when it next checks in.")
}

/**
 * Grant a cloud scene the account's API keys it asks for. The row's key
 * choices follow (docs/service-keys.md; the SPA's serviceKeysFollowingGrant):
 * a service taken away is refused, one given back that a choice refused gets
 * the default key.
 */
suspend fun FrameOsService.grantSettings(frame: Frame, storeSceneId: String, groups: List<String>) {
    val followed = mutableMapOf<String, JsonValue>()
    val rows = cloudRows(frame).map { row ->
        if (row["scene_id"].string != storeSceneId) return@map row
        serviceKeysFollowingGrant(row["service_keys"], groups)?.let { followed[storeSceneId] = it }
        JsonValue.Obj(row.obj.orEmpty() + ("granted_settings_groups" to JsonValue.of(groups)))
    }
    pushCloudRows(frame, rows, activeSceneId(frame), serviceKeys = followed)
}

/** A row's `service_keys` after its grant changed; null when it has none. */
internal fun serviceKeysFollowingGrant(serviceKeys: JsonValue?, granted: List<String>): JsonValue? {
    val byScene = serviceKeys.obj?.ifEmpty { null } ?: return null
    return JsonValue.Obj(
        byScene.mapValues { (_, bindings) ->
            JsonValue.Obj(
                bindings.obj.orEmpty().mapValues { (service, ref) ->
                    if (service in granted) ref.nonNull ?: JsonValue.Str("default") else JsonValue.Null
                },
            )
        },
    )
}

// region the preview row

/** The backend's route has an underscore, the cloud's a hyphen. */
private fun FrameOsService.previewPath(frame: Frame) =
    framePath(frame, if (kind == PlaneKind.BACKEND) "/scene_preview" else "/scene-preview")

/** Discard the preview the frame shows and push the saved list back. */
suspend fun FrameOsService.discardPreview(frame: Frame): ActionOutcome {
    try {
        client.call("DELETE", previewPath(frame))
    } catch (error: ApiError) {
        // 404: nothing to discard.
        if (error.status != 404) throw error
    }
    if (kind == PlaneKind.BACKEND) return deploy(frame)
    pushCloudRows(frame, cloudRows(frame))
    return ActionOutcome.queued("Discarded. The frame goes back to its scenes when it next checks in.")
}

/** Put the previewed scene on the frame's list, its id kept (scenesLogic.installPreviewScene). */
suspend fun FrameOsService.installPreview(frame: Frame): ActionOutcome {
    val scene = client.get(previewPath(frame))["scene"]
    val sceneId = scene["id"].string ?: throw ApiError(404, "The frame shows no preview.")
    val content = scene.obj.orEmpty()
    if (kind == PlaneKind.BACKEND) {
        val scenes = frame["scenes"].items
        val held = scenes.any { it["id"].string == sceneId }
        return saveBackendScenes(frame, if (held) scenes else scenes + JsonValue.Obj(content - "default"))
    }
    // As the SPA's cloudFrameScenesSave: the scene goes to the store without
    // what belongs to the install (origin, button map, layout, keys), those
    // ride the row, the frame's snapshot becomes its cover, and installing grants it
    // the keys it declares.
    val storeId = createStoreScene(
        name = content["name"].string ?: "Preview",
        scenes = listOf(JsonValue.Obj(content - "eventMap" - "layout" - "keys" - "origin")),
        extra = mapOf("preview_from_frame" to jsonObject("frame_id" to frame.id, "scene_id" to sceneId)),
    ) ?: throw ApiError(0, "The scene could not be saved to your scenes.")
    val row = buildMap {
        put("scene_id", JsonValue.Str(storeId))
        put("granted_settings_groups", JsonValue.of(declaredServiceSettingGroups(jsonArray(scene))))
        content["eventMap"].nonNull?.let { put("event_maps", jsonObject(sceneId to it)) }
        content["layout"].nonNull?.let { put("layouts", jsonObject(sceneId to it)) }
        content["keys"].nonNull?.let { put("service_keys", jsonObject(sceneId to it)) }
    }
    pushCloudRows(frame, cloudRows(frame) + JsonValue.Obj(row), activeSceneId = sceneId)
    return ActionOutcome.queued("Installed. It stays on the frame's list.")
}

/**
 * Cloud: a private scene of the account's own (`POST /api/account/scenes`),
 * its id, or null when the answer holds none. The store's moderation runs
 * first, which can take over a minute.
 */
internal suspend fun FrameOsService.createStoreScene(
    name: String, scenes: List<JsonValue>, extra: Map<String, JsonValue> = emptyMap(),
): String? {
    val body = mapOf("name" to JsonValue.Str(name), "scenes" to JsonValue.Arr(scenes)) + extra
    return client.post("/api/account/scenes", jsonObject(body), timeoutSeconds = 120)["scene"]["id"].string
}

// endregion
