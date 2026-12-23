package net.frameos.kit.services

import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import net.frameos.kit.RepoFixtures
import net.frameos.kit.contracts.LayoutStarters
import net.frameos.kit.contracts.SceneLayouts
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.models.InstalledScene

/**
 * Layouts on a real plane (docs/scene-layouts.md), the same steps on both: a
 * starter added (on every scene when none wore one), one scene's layout with
 * settings, taken off again, and the layout removed.
 */
internal suspend fun layoutRoundTrip(service: FrameOsService, frameId: String) {
    suspend fun installed() = service.installedScenes(service.frame(frameId))
    fun common(scenes: List<InstalledScene>) = SceneLayouts.commonId(
        scenes.filterNot { it.isLayout }.map { it.scene }, scenes.filter { it.isLayout }.map { it.id }.toSet(),
    )

    // A scene to dress: the store's first, or the repo's Word clock as a
    // private scene of the account (a fresh cloud has no store).
    if (installed().all { it.isLayout }) {
        var item = service.catalog().items.firstOrNull { !it.needsShell }
        if (item == null && service.kind == PlaneKind.CLOUD) {
            service.createStoreScene("Word clock", RepoFixtures.scenes("repo/scenes/samples/Word clock/scenes.json").items)
            item = service.catalog(mine = true).items.firstOrNull()
        }
        service.install(assertNotNull(item, "nothing to install"), service.frame(frameId), activate = false)
    }
    val before = installed()
    val content = assertNotNull(before.firstOrNull { !it.isLayout })

    // A starter: a new layout, with an id of its own.
    val starter = LayoutStarters.all.first { it.name == "Top bar" }
    service.addLayouts(service.frame(frameId), listOf(starter), before)
    val added = installed()
    val layout = assertNotNull(added.firstOrNull { it.isLayout && it.id !in before.map { old -> old.id } }, "the layout is not on the list")
    assertEquals("Top bar", layout.name)
    assertNotEquals(starter.scene["id"], layout.scene["id"])
    if (common(before) == "") assertEquals(layout.id, common(added), "a frame wearing none puts the first on every scene")

    // Two more at once, the second the default: on every scene, whatever they wore.
    val pair = listOf("Bottom bar", "Polaroid").map { name -> LayoutStarters.all.first { it.name == name } }
    service.addLayouts(service.frame(frameId), pair, added, default = pair[1])
    val several = installed()
    val polaroid = assertNotNull(several.firstOrNull { it.isLayout && it.name == "Polaroid" && it.id !in added.map { old -> old.id } })
    assertEquals(polaroid.id, common(several))
    val bottomBar = assertNotNull(several.firstOrNull { it.isLayout && it.name == "Bottom bar" && it.id !in added.map { old -> old.id } })
    service.removeScene(service.frame(frameId), polaroid)
    service.removeScene(service.frame(frameId), bottomBar)

    // One scene: this layout, with settings.
    val dressed = SceneLayouts.ref(layout.id, jsonObject("title" to "IT bar").entries)
    service.setSceneLayouts(service.frame(frameId), installed(), mapOf(content.id to dressed))
    assertEquals(dressed, installed().first { it.id == content.id }.scene["layout"])

    // Off again.
    service.setSceneLayouts(service.frame(frameId), installed(), mapOf(content.id to JsonValue.Null))
    assertNull(installed().first { it.id == content.id }.scene["layout"])

    // And the layout goes.
    service.removeScene(service.frame(frameId), layout)
    assertFalse(installed().any { it.id == layout.id })
}
