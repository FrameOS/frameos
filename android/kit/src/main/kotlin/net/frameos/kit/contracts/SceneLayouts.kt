package net.frameos.kit.contracts

import java.util.Base64
import java.util.UUID
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string

/**
 * Which layout each scene wears, as the SPA reads and writes it
 * (frontend/src/utils/sceneLayouts.ts): `layout: {sceneId, state?}` on the
 * installed scene, the install's and never the scene's
 * (docs/scene-layouts.md).
 */
object SceneLayouts {
    fun isLayout(scene: JsonValue): Boolean = scene["settings"]["isLayout"].bool == true

    /**
     * A layout that runs the frame's scenes side by side, in windows or tiles
     * (`settings.desktop`, isDesktopLayout).
     */
    fun isDesktop(scene: JsonValue): Boolean = isLayout(scene) && scene["settings"]["desktop"].bool == true

    /** A layout ref as it is written; empty settings are no settings (the SPA's sceneLayoutRef). */
    fun ref(value: JsonValue?): JsonValue? {
        val sceneId = value["sceneId"].strictString?.ifEmpty { null } ?: return null
        return ref(sceneId, value["state"].obj.orEmpty())
    }

    /** A ref to [layoutId] with these settings; empty settings are left off. */
    fun ref(layoutId: String, state: Map<String, JsonValue> = emptyMap()): JsonValue =
        if (state.isEmpty()) jsonObject("sceneId" to layoutId) else jsonObject("sceneId" to layoutId, "state" to state)

    /**
     * Layouts split as the frame's settings page splits them (layoutGroups):
     * the desktops, then the layouts around one scene, each in the order
     * given. A kind with nothing in it is left out.
     */
    fun <T> groups(layouts: List<T>, isDesktop: (T) -> Boolean): List<LayoutGroup<T>> {
        val (desktops, rest) = layouts.partition(isDesktop)
        return listOf(LayoutGroup("desktops", "Desktops", desktops), LayoutGroup("fullScreen", "Full screen", rest))
            .filter { it.items.isNotEmpty() }
    }

    /**
     * The layout a scene wears, by what the frame still has: one removed since
     * reads as none (the runtime draws such a scene without one too).
     */
    fun current(scene: JsonValue, layoutIds: Set<String>): JsonValue? =
        ref(scene["layout"])?.takeIf { it["sceneId"].string in layoutIds }

    /**
     * The layout id every scene shares ("" when none of them wears one), or
     * null when they differ (commonSceneLayoutId).
     */
    fun commonId(contents: List<JsonValue>, layoutIds: Set<String>): String? {
        val ids = contents.map { current(it, layoutIds)["sceneId"].string.orEmpty() }.distinct()
        return if (ids.size > 1) null else ids.firstOrNull().orEmpty()
    }

    /**
     * The frame's active layout (activeFrameLayout): the one every scene on
     * the list wears, with the settings the first of them has; null while they
     * differ or wear none. Scenes that join the frame wear it too
     * (withActiveLayoutOnNewScenes).
     */
    fun active(scenes: List<JsonValue>): JsonValue? {
        val (layouts, contents) = scenes.partition(::isLayout)
        val layoutIds = layouts.mapNotNull { it["id"].string }.toSet()
        if (contents.isEmpty() || commonId(contents, layoutIds).isNullOrEmpty()) return null
        return current(contents.first(), layoutIds)
    }

    /** The scene wearing [layout] (a ref, or null for none). */
    fun with(scene: JsonValue, layout: JsonValue?): JsonValue {
        val bare = scene.obj.orEmpty() - "layout"
        return JsonValue.Obj(ref(layout)?.let { bare + ("layout" to it) } ?: bare)
    }

    /**
     * What every scene wears once one layout (or "" for none) is picked for
     * all of them: layouts are left alone, and a scene already wearing it
     * keeps its settings (withLayoutOnEveryScene).
     */
    fun onEveryScene(scenes: List<JsonValue>, layoutId: String): List<JsonValue> = scenes.map { scene ->
        val worn = ref(scene["layout"])
        when {
            isLayout(scene) -> scene
            layoutId.isEmpty() -> with(scene, null)
            worn["sceneId"].string == layoutId -> with(scene, worn)
            else -> with(scene, ref(layoutId))
        }
    }
}

/**
 * Layouts of one kind under a heading, as the SPA's `layoutGroups` and the
 * frame's own settings page head them: "Desktops", "Full screen". [kind] is
 * "desktops" or "fullScreen".
 */
data class LayoutGroup<T>(val kind: String, val title: String, val items: List<T>)

class LayoutStarter(
    val name: String,
    val description: String,
    /** The sample's thumb.jpg. */
    val image: ByteArray?,
    /** The layout scene, as the sample has it (its id is replaced when added). */
    val scene: JsonValue,
)

/**
 * The layout starters (docs/scene-layouts.md "Starters"): every repo sample
 * whose scene is a layout, as the SPA offers them
 * (frontend/src/generated/layoutStarters.ts). Every list of them is written by
 * frontend/scripts/generateLayoutStarters.mjs from repo/scenes/samples;
 * SceneLayoutsTest checks this one against the samples.
 */
object LayoutStarters {
    val all: List<LayoutStarter> by lazy {
        Contracts.load("LayoutStarters.json").items.map { entry ->
            LayoutStarter(
                name = entry["name"].string.orEmpty(),
                description = entry["description"].string.orEmpty(),
                image = entry["image"].string?.let { Base64.getDecoder().decode(it.substringAfter(',')) },
                scene = checkNotNull(entry["scene"]) { "a layout starter without its scene" },
            )
        }
    }

    /** The starters as every list of them shows them: the desktops, then the full screen layouts. */
    val groups: List<LayoutGroup<LayoutStarter>> by lazy { SceneLayouts.groups(all) { SceneLayouts.isDesktop(it.scene) } }

    /**
     * The starter as a new scene for a frame: a fresh id, so the same starter
     * can be added twice (the SPA's applyTemplate gives template scenes new
     * ids too), and never the frame's boot scene.
     */
    fun newScene(starter: LayoutStarter, id: String = UUID.randomUUID().toString()): JsonValue =
        JsonValue.Obj(starter.scene.obj.orEmpty() - "default" - "layout" + ("id" to JsonValue.Str(id)))
}
