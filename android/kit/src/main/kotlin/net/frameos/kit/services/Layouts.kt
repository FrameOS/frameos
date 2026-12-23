package net.frameos.kit.services

import net.frameos.kit.contracts.LayoutStarter
import net.frameos.kit.contracts.LayoutStarters
import net.frameos.kit.contracts.SceneLayouts
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonArray
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.models.SceneIds

// A frame's layouts (docs/scene-layouts.md), as the SPA's Layouts settings
// change them (frameLayoutsLogic, sceneLayoutLogic): which layout each scene
// wears, its settings for that scene, and adding starters. What a scene wears
// is the install's: on a backend `layout` on the frame's scene entry (saved,
// then deployed), on the cloud the assignment row's `layouts` by runtime scene
// id (cloudFrameScenesSave.ts).

/**
 * Sets what scenes wear: [changes] maps runtime scene ids to a layout ref
 * (`{sceneId, state?}`) or JSON null for none. [installed] is the list the app
 * shows (it says which cloud row holds which runtime scene).
 */
suspend fun FrameOsService.setSceneLayouts(
    frame: Frame, installed: List<InstalledScene>, changes: Map<String, JsonValue>,
): ActionOutcome {
    if (changes.isEmpty()) return ActionOutcome.done("Nothing changed.")
    if (kind == PlaneKind.BACKEND) {
        return saveBackendScenes(
            frame, frame["scenes"].items.map { scene -> changes[scene["id"].string]?.let { SceneLayouts.with(scene, it) } ?: scene },
        )
    }
    val rows = cloudRows(frame)
    pushCloudRows(frame, rows, layouts = cloudLayouts(rows, installed, changes))
    return ActionOutcome.queued("Saved. The frame gets it when it next checks in.")
}

/**
 * Each touched row's new `layouts` (JSON null when none is left): rows that
 * keep theirs are left out, which the cloud reads as "keep".
 */
internal fun cloudLayouts(
    rows: List<JsonValue>, installed: List<InstalledScene>, changes: Map<String, JsonValue>,
): Map<String, JsonValue> {
    val runtimeIds = installed.groupBy({ it.storeSceneId }, { it.id })
    return buildMap {
        for (row in rows) {
            val storeId = row["scene_id"].string ?: continue
            val touched = runtimeIds[storeId].orEmpty().filter { it in changes }
            if (touched.isEmpty()) continue
            val worn = touched.mapNotNull { id -> SceneLayouts.ref(changes[id])?.let { id to it } }
            val layouts = row["layouts"].obj.orEmpty() - touched.toSet() + worn
            put(storeId, if (layouts.isEmpty()) JsonValue.Null else JsonValue.Obj(layouts))
        }
    }
}

/**
 * Adds [starters] as new layouts, in one save. [default], one of them, goes on
 * every scene; with none said the first does on a frame whose scenes wear no
 * layout, and next to one already in use they wait to be picked (the SPA's
 * addStarterLayout). Cloud: each starter becomes a private scene of the account
 * first, then joins the list.
 */
suspend fun FrameOsService.addLayouts(
    frame: Frame, starters: List<LayoutStarter>, installed: List<InstalledScene>, default: LayoutStarter? = null,
): ActionOutcome {
    if (starters.isEmpty()) return ActionOutcome.done("Nothing changed.")
    val added = starters.map { it to LayoutStarters.newScene(it) }
    val contents = installed.filter { !it.isLayout && !SceneIds.isBuiltIn(it.id) }
    val layoutIds = installed.filter { it.isLayout }.map { it.id }.toSet()
    val wearsNone = SceneLayouts.commonId(contents.map { it.scene }, layoutIds) == ""
    val worn = added.firstOrNull { it.first == default } ?: if (wearsNone) added.first() else null
    val wornId = worn?.second["id"].string.orEmpty()
    if (kind == PlaneKind.BACKEND) {
        val scenes = frame["scenes"].items + added.map { it.second }
        return saveBackendScenes(frame, if (worn != null) SceneLayouts.onEveryScene(scenes, wornId) else scenes)
    }
    val newRows = added.map { (starter, scene) ->
        val storeId = createStoreScene(starter.name, listOf(scene))
            ?: throw ApiError(0, "The layout could not be saved to your scenes.")
        jsonObject("scene_id" to storeId, "granted_settings_groups" to jsonArray())
    }
    val rows = cloudRows(frame)
    val layouts = if (worn != null) {
        cloudLayouts(rows, installed, contents.associate { it.id to SceneLayouts.ref(wornId) })
    } else {
        emptyMap()
    }
    pushCloudRows(frame, rows + newRows, layouts = layouts)
    return ActionOutcome.queued(
        if (worn != null) {
            "Added, with ${worn.first.name} on every scene. The frame gets it when it next checks in."
        } else {
            "Added. Pick one for the scenes that should wear it."
        },
    )
}
