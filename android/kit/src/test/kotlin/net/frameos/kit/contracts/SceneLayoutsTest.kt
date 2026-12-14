package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string

/**
 * Layouts (docs/scene-layouts.md): the starters the app offers are the repo's
 * layout samples, and what scenes wear follows the SPA's rules
 * (frontend/src/utils/sceneLayouts.ts).
 */
class SceneLayoutsTest {
    private fun scene(id: String, layout: JsonValue? = null): JsonValue =
        if (layout == null) jsonObject("id" to id) else jsonObject("id" to id, "layout" to layout)

    private fun layout(id: String, desktop: Boolean = false): JsonValue =
        jsonObject("id" to id, "settings" to mapOf("isLayout" to true, "desktop" to desktop))

    private val dark = jsonObject("dark" to true).entries

    /**
     * As frontend/scripts/generateLayoutStarters.mjs picks them: every sample
     * whose first scene is a layout. A sample added without re-running the
     * script fails here.
     */
    @Test
    fun `starters are the repo's layout samples`() {
        val samples = checkNotNull(RepoFixtures.root.resolve("repo/scenes/samples").listFiles())
        val expected = samples.map { it.resolve("scenes.json") }.filter { it.isFile }
            .mapNotNull { JsonValue.parse(it.readText())[0] }.filter(SceneLayouts::isLayout).map { it["name"].string }
        assertTrue(expected.isNotEmpty())
        assertEquals(expected.toSet(), LayoutStarters.all.map { it.name }.toSet())
        for (starter in LayoutStarters.all) {
            assertTrue(SceneLayouts.isLayout(starter.scene), starter.name)
            assertTrue(starter.description.isNotEmpty(), starter.name)
            assertEquals(listOf(0xFF.toByte(), 0xD8.toByte()), starter.image?.take(2), "${starter.name} has no JPEG picture")
        }
    }

    /** As the SPA's LAYOUT_STARTER_GROUPS and the frame's settings page: the desktops, then the rest. */
    @Test
    fun `starters list the desktops apart from the full screen layouts`() {
        assertEquals(listOf("Desktops", "Full screen"), LayoutStarters.groups.map { it.title })
        assertEquals(
            listOf("BeOS", "Classic Mac", "Commander", "macOS", "NeXTSTEP", "Omarchy", "OS/2 Warp", "Tiling", "Windows 98"),
            LayoutStarters.groups.first().items.map { it.name },
        )
        val groups = SceneLayouts.groups(listOf(layout("bar"), layout("w98", desktop = true)), SceneLayouts::isDesktop)
        assertEquals(listOf("desktops" to "w98", "fullScreen" to "bar"), groups.map { it.kind to it.items.single()["id"].string })
        assertFalse(SceneLayouts.isDesktop(jsonObject("settings" to mapOf("desktop" to true))))
    }

    @Test
    fun `an added starter gets a fresh id and no boot flag`() {
        val starter = LayoutStarters.all.first()
        val one = LayoutStarters.newScene(starter)
        assertNotEquals(starter.scene["id"], one["id"])
        assertNotEquals(one["id"], LayoutStarters.newScene(starter)["id"])
        assertNull(one["default"])
        assertTrue(SceneLayouts.isLayout(one))
        assertEquals(starter.scene["nodes"], one["nodes"])
    }

    @Test
    fun `what every scene wears`() {
        val layouts = setOf("bar", "rail")
        val bar = SceneLayouts.ref("bar")
        fun common(vararg scenes: JsonValue) = SceneLayouts.commonId(scenes.toList(), layouts)
        assertEquals("", common(scene("a"), scene("b")))
        assertEquals("bar", common(scene("a", bar), scene("b", SceneLayouts.ref("bar", dark))))
        assertNull(common(scene("a", bar), scene("b")))
        // A layout the frame no longer has reads as none.
        assertEquals("", common(scene("a", SceneLayouts.ref("removed")), scene("b")))
    }

    @Test
    fun `the frame's active layout`() {
        val a = scene("a", SceneLayouts.ref("bar", dark))
        val b = scene("b", SceneLayouts.ref("bar"))
        assertEquals(SceneLayouts.ref("bar", dark), SceneLayouts.active(listOf(layout("bar"), a, b)))
        assertNull(SceneLayouts.active(listOf(layout("bar"), a, scene("c"))), "the scenes differ")
        assertNull(SceneLayouts.active(listOf(a, b)), "a layout the frame no longer has")
        assertNull(SceneLayouts.active(listOf(layout("bar"))))
    }

    @Test
    fun `picking one for every scene`() {
        val scenes = listOf(scene("a", SceneLayouts.ref("bar", dark)), scene("b", SceneLayouts.ref("rail")), scene("c"), layout("bar"))
        val worn = SceneLayouts.onEveryScene(scenes, "bar")
        // A scene already wearing it keeps its settings; layouts are left alone.
        assertEquals(
            listOf(SceneLayouts.ref("bar", dark), SceneLayouts.ref("bar"), SceneLayouts.ref("bar"), null), worn.map { it["layout"] },
        )
        assertTrue(SceneLayouts.onEveryScene(worn, "").all { it["layout"] == null })
        // Empty settings are no settings (sceneLayoutRef).
        assertEquals(SceneLayouts.ref("bar"), SceneLayouts.ref(jsonObject("sceneId" to "bar", "state" to mapOf<String, Any>())))
        assertNull(SceneLayouts.ref(jsonObject("state" to mapOf("x" to 1))))
        assertNotNull(SceneLayouts.with(scene("a"), SceneLayouts.ref("bar"))["layout"])
    }
}
