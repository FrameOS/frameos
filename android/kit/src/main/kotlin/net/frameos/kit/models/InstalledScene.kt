package net.frameos.kit.models

import net.frameos.kit.contracts.SceneApp
import net.frameos.kit.contracts.SceneField
import net.frameos.kit.contracts.SceneForm
import net.frameos.kit.contracts.SceneLayouts
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.obj
import net.frameos.kit.core.string

/**
 * A scene on a frame's list. On a backend the frame row holds the scene JSON;
 * on the cloud a row is a store scene assignment whose runtime scenes come
 * from the store's scenes.json (the SPA's fetchCloudFrameScenes,
 * frontend/src/models/framesModel.tsx).
 */
data class InstalledScene(
    /** The runtime scene JSON (a stub with no nodes when the store could not be read). */
    val scene: JsonValue,
    /** Cloud: the store scene this runtime scene came with. */
    val storeSceneId: String? = null,
    /** Cloud: the version the frame holds (`assigned_version ?? scene_version`). */
    val heldVersion: Int? = null,
    val latestVersion: Int? = null,
    val updateAvailable: Boolean = false,
    /** Cloud: how many runtime scenes ride the same store scene (they go together). */
    val packSize: Int = 1,
    val declaredSettingsGroups: List<String> = emptyList(),
    val grantedSettingsGroups: List<String> = emptyList(),
) {
    val id: String get() = scene["id"].string ?: storeSceneId.orEmpty()
    val name: String get() = scene["name"].string.orEmpty().ifEmpty { "Untitled scene" }
    val isLayout: Boolean get() = SceneLayouts.isLayout(scene)
    val isDefault: Boolean get() = scene["default"].bool == true
    val fields: List<SceneField> get() = SceneForm.stateFields(scene)

    /** A scene of its own, not the stub: nodes, or one app (docs/scene-apps.md). */
    val hasContent: Boolean get() = scene["nodes"].items.isNotEmpty() || SceneApp.key(scene).isNotEmpty()
    val refreshInterval: Double? get() = scene["settings"]["refreshInterval"].double
    val missingSettingsGroups: List<String> get() = declaredSettingsGroups - grantedSettingsGroups.toSet()
}

/** `scene_preview` on the frame: a scene shown for now (docs/scene-previews.md). */
data class ScenePreview(val sceneId: String?, val name: String, val source: String, val at: String?) {
    companion object {
        fun of(value: JsonValue?): ScenePreview? {
            if (value.obj == null) return null
            return ScenePreview(
                sceneId = value["scene_id"].string,
                name = value["name"].string ?: "Preview",
                source = value["source"].string ?: "editor",
                at = value["at"].string,
            )
        }
    }
}

/** The values of every scene's fields as the frame last reported them (`GET …/states`, both planes). */
data class FrameStates(
    val activeSceneId: String? = null,
    val states: Map<String, Map<String, JsonValue>> = emptyMap(),
    /** The plane is fetching newer values: ask again after [retryAfter] seconds. */
    val refreshing: Boolean = false,
    val retryAfter: Double? = null,
)

/**
 * Legacy runtimes report a handed scene as `uploaded/<id>` (the SPA's
 * publicSceneId, frontend/src/utils/systemScenes.ts).
 */
object SceneIds {
    fun publicId(id: String): String = id.removePrefix("uploaded/")

    fun same(a: String?, b: String?): Boolean = !a.isNullOrEmpty() && !b.isNullOrEmpty() && publicId(a) == publicId(b)

    /** The scenes every runtime has built in: never on a list. */
    fun isBuiltIn(id: String): Boolean = id in setOf("system/sceneSwitcher", "system/sceneSettings", "system/index")
}
