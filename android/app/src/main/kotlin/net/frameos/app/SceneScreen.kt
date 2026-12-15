package net.frameos.app

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.SceneForm
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.services.sceneImage

/**
 * A scene on a frame: its picture, its public fields as a form, and Activate
 * or Apply; the layout it wears, Update, the API keys it asks for, Start on
 * boot, Remove. The iOS app's SceneSheet (the SPA's ExpandedScene drawer,
 * without the diagram).
 */
@Composable
fun SceneScreen(app: AppModel, model: FrameModel, plane: PlaneKind, sceneId: String, open: (Screen) -> Unit, back: () -> Unit) {
    // The list's copy, read again after every reload: a page holds the id.
    val scene = model.scene(sceneId)
    val frame = model.frame
    if (scene == null || frame == null) {
        Missing("Scene", !model.scenesLoaded || model.scenesLoading, "This scene is no longer on the frame.", back)
        return
    }
    var edits by rememberPageState("edits") { emptyMap<String, JsonValue>() }
    var confirmRemove by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val reported = model.values(scene)
    val fields = SceneForm.visiblePublicFields(scene.fields, listOf(reported, edits))
    val active = model.isActive(scene)
    // Activate sends every visible value; Apply only what was changed.
    val changed = if (active) edits else (reported + edits).filterKeys { key -> fields.any { it.name == key } }

    Page(scene.name, back) {
        row("picture") { ScenePicture(app, model, scene) }

        if (!scene.hasContent && scene.storeSceneId != null) {
            section("unreadable") { Warning("The store could not hand out this scene's content, so its settings cannot be shown.") }
        }

        if (fields.isNotEmpty()) {
            section(
                "fields", "Settings",
                if (active) "Apply sends these values to the frame and renders." else "Activate shows the scene with these values.",
            ) {
                SceneFields(
                    fields,
                    value = { edits[it.name] ?: reported[it.name] ?: it.defaultValue ?: JsonValue.Null },
                    onChange = { field, value -> edits = edits + (field.name to value) },
                )
            }
        }

        section("activate") {
            BusyButton(
                if (active) "Apply" else "Activate", Modifier.fillMaxWidth(),
                enabled = !(active && changed.isEmpty()),
                icon = if (active) R.drawable.ic_check else R.drawable.ic_play,
            ) {
                model.activate(scene, SceneForm.applyState(fields, changed))?.join()
                edits = emptyMap()
                back()
            }
        }

        if (!scene.isLayout && model.layouts.isNotEmpty()) {
            section("layout", footer = "Drawn around this scene. The frame's Layouts section sets it for every scene.") {
                SceneLayoutRows(model, scene, open)
            }
        }

        val latest = scene.latestVersion
        if (scene.updateAvailable && latest != null) {
            section("update", footer = "The frame holds version ${scene.heldVersion ?: "?"}. Your settings stay.") {
                BusyButton("Update scene to version $latest", kind = ButtonKind.OUTLINED, icon = R.drawable.ic_download) {
                    model.update(scene)?.join()
                    back()
                }
            }
        }

        if (scene.missingSettingsGroups.isNotEmpty()) {
            section(
                "keys",
                footer = "It asks for: ${scene.missingSettingsGroups.joinToString(", ")}. " +
                    "Keys are delivered only to scenes you grant them to.",
            ) {
                BusyButton("Give it the API keys it asks for", kind = ButtonKind.OUTLINED, icon = R.drawable.ic_key) {
                    model.grant(scene)?.join()
                    back()
                }
            }
        }

        if (plane == PlaneKind.BACKEND && !scene.isDefault) {
            section("boot", footer = "The frame shows this scene when it starts. Saved and deployed.") {
                BusyButton("Start on boot", kind = ButtonKind.OUTLINED, icon = R.drawable.ic_power) { model.startOnBoot(scene)?.join() }
            }
        }

        section(
            "remove",
            footer = if (scene.packSize > 1) {
                "This scene came with ${scene.packSize - 1} more in one store scene; they are removed together."
            } else {
                null
            },
        ) {
            BusyButton("Remove from frame", kind = ButtonKind.DESTRUCTIVE, icon = R.drawable.ic_delete) { confirmRemove = true }
        }
    }

    if (confirmRemove) {
        ConfirmDialog(
            "Remove ${scene.name}?",
            if (plane == PlaneKind.BACKEND) {
                "The frame's list is saved without it and deployed."
            } else {
                "The frame gets its list without it when it next checks in."
            },
            "Remove",
            dismiss = { confirmRemove = false },
        ) {
            scope.launch {
                model.remove(scene)?.join()
                back()
            }
        }
    }
}

/** The scene's own picture, at most 320 dp tall: a portrait panel's at the page's width pushed its settings off it. */
@Composable
private fun ScenePicture(app: AppModel, model: FrameModel, scene: InstalledScene) {
    val frame = model.frame ?: return
    var aspect by remember(scene.id) { mutableStateOf<Double?>(null) }
    val service = app.service
    Box(Modifier.fillMaxWidth().padding(top = 12.dp).heightIn(max = 320.dp), contentAlignment = Alignment.Center) {
        val shape = RoundedCornerShape(8.dp)
        RemoteImage(
            key = "scene-large:${frame.id}:${scene.id}:${app.imageVersions[frame.id] ?: 0}",
            load = { service?.sceneImage(frame, scene.id, thumb = false) ?: throw ApiError(0, "Signed out.") },
            modifier = Modifier.aspectRatio((aspect ?: frame.aspectRatio).toFloat()).clip(shape),
            onAspect = { aspect = it },
        ) {
            Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant))
        }
    }
}

/** The layout the scene wears, and its settings for this scene. */
@Composable
private fun SceneLayoutRows(model: FrameModel, scene: InstalledScene, open: (Screen) -> Unit) {
    val wornId = model.wornLayoutId(scene)
    ChoiceRow("Layout", listOf(Choice("", "No layout")) + layoutChoices(model), wornId) { model.setLayout(scene, it) }
    val layout = model.layouts.firstOrNull { it.id == wornId }
    if (layout != null && layout.fields.isNotEmpty()) {
        LinkRow("Layout settings", R.drawable.ic_tune) {
            open(Screen.LayoutSettingsPage(model.frameId, layout.id, listOf(scene.id), "For ${scene.name}"))
        }
    }
}

/** A layout picker's choices: under "Desktops" and "Full screen" when the frame has both kinds (the SPA's LayoutOptions). */
fun layoutChoices(model: FrameModel): List<Choice<String>> {
    val groups = model.layoutGroups
    return groups.flatMap { group -> group.items.map { Choice(it.id, it.name, group.title.takeIf { groups.size > 1 }) } }
}
