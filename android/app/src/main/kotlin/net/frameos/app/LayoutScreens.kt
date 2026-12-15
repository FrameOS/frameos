package net.frameos.app

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.LayoutStarter
import net.frameos.kit.contracts.LayoutStarters
import net.frameos.kit.contracts.SceneForm
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.InstalledScene

// A frame's layouts (docs/scene-layouts.md), as the SPA's Layouts settings
// have them (layoutsSection.tsx, SceneSettings' Layout select): one layout
// for every scene or each its own, a layout's settings for the scenes that
// wear it, and the starters to add one from. The iOS app's LayoutsViews.

private const val DIFFERENT_LAYOUTS = "\u0001different"

/** Under Scenes on the frame page, when the frame has a layout. */
fun LazyListScope.layoutsSection(model: FrameModel, open: (Screen) -> Unit) {
    section(
        "layouts", "Layouts",
        "A layout is drawn around the scenes that wear it, like a bar with the clock. " +
            "Pick one for every scene here, or each scene's own in its settings.",
    ) {
        val common = model.commonLayoutId
        val choices = buildList {
            if (common == null) add(Choice(DIFFERENT_LAYOUTS, "Different layouts"))
            add(Choice("", "No layout"))
            addAll(layoutChoices(model))
        }
        ChoiceRow("Layout", choices, common ?: DIFFERENT_LAYOUTS) { id ->
            if (id != DIFFERENT_LAYOUTS) model.setLayoutForEveryScene(id)
        }
        for (layout in model.layouts) {
            LinkRow(layout.name, R.drawable.ic_layout, wornWords(model, layout)) { open(Screen.LayoutPage(model.frameId, layout.id)) }
        }
        LinkRow("New layout", R.drawable.ic_add) { open(Screen.FramePart(model.frameId, Screen.Part.LAYOUT_STARTERS)) }
    }
}

private fun wornWords(model: FrameModel, layout: InstalledScene): String {
    val wearing = model.scenesWearing(layout).size
    val total = model.listedScenes.size
    return when {
        wearing == 0 -> "Not on any scene"
        wearing == total -> if (total == 1) "On the scene" else "On every scene"
        else -> "On $wearing of $total scenes"
    }
}

/** One layout: which scenes wear it, its settings for them, and Remove. */
@Composable
fun LayoutScreen(model: FrameModel, layoutId: String, open: (Screen) -> Unit, back: () -> Unit) {
    val layout = model.layouts.firstOrNull { it.id == layoutId }
    if (layout == null) {
        Missing("Layout", !model.scenesLoaded || model.scenesLoading, "This layout is gone.", back)
        return
    }
    var confirmRemove by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val wearing = model.scenesWearing(layout)
    Page(layout.name, back) {
        val description = layout.scene["description"].string ?: LayoutStarters.all.firstOrNull { it.name == layout.name }?.description
        if (!description.isNullOrEmpty()) section("description") { Text(description) }
        section("worn", "Worn by") {
            if (wearing.isEmpty()) {
                Text("No scene wears it yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                for (scene in wearing) Text(scene.name)
            }
            if (wearing.size < model.listedScenes.size) {
                BusyButton("Put on every scene", kind = ButtonKind.OUTLINED, icon = R.drawable.ic_layout) {
                    model.setLayoutForEveryScene(layout.id)?.join()
                }
            }
        }
        if (layout.fields.isNotEmpty()) {
            section(
                "settings",
                footer = if (wearing.isEmpty()) {
                    "Its settings live with the scenes that wear it: put it on one first."
                } else {
                    "Each scene can also have its own, in that scene's settings."
                },
            ) {
                LinkRow("Settings", R.drawable.ic_tune, enabled = wearing.isNotEmpty()) {
                    open(
                        Screen.LayoutSettingsPage(
                            model.frameId, layout.id, wearing.map { it.id },
                            if (wearing.size > 1) "For every scene wearing it" else null,
                        ),
                    )
                }
            }
        }
        section("remove") {
            BusyButton("Remove from frame", kind = ButtonKind.DESTRUCTIVE, icon = R.drawable.ic_delete) { confirmRemove = true }
        }
    }
    if (confirmRemove) {
        ConfirmDialog(
            "Remove ${layout.name}?", "The scenes that wear it are drawn without a layout.", "Remove",
            dismiss = { confirmRemove = false },
        ) {
            scope.launch {
                model.remove(layout)?.join()
                back()
            }
        }
    }
}

/** A layout's fields, saved as `layout.state` on the scenes the page was opened for. */
@Composable
fun LayoutSettingsScreen(model: FrameModel, plane: PlaneKind, page: Screen.LayoutSettingsPage, back: () -> Unit) {
    val layout = model.layouts.firstOrNull { it.id == page.layoutId }
    val scenes = page.sceneIds.mapNotNull { model.scene(it) }
    if (layout == null || scenes.isEmpty()) {
        Missing("Layout settings", !model.scenesLoaded || model.scenesLoading, "This layout is gone.", back)
        return
    }
    // What the first scene has: one form for all of them.
    var draft by rememberPageState("draft") { model.wornLayout(scenes.first())["state"].obj.orEmpty() }
    val fields = SceneForm.visiblePublicFields(layout.fields, listOf(draft))
    Page("${layout.name} settings", back) {
        section("fields", page.heading) {
            SceneFields(
                fields,
                value = { draft[it.name] ?: it.defaultValue ?: JsonValue.Null },
                onChange = { field, value -> draft = draft + (field.name to value) },
            )
        }
        section("save", footer = if (plane == PlaneKind.BACKEND) "Saved and deployed." else "The frame gets them when it next checks in.") {
            BusyButton("Save", Modifier.fillMaxWidth()) {
                model.saveLayoutSettings(layout, scenes, draft)?.join()
                back()
            }
        }
    }
}

/** The starters (docs/scene-layouts.md "Starters"): the repo's layout samples. */
@Composable
fun LayoutStartersScreen(model: FrameModel, back: () -> Unit, done: () -> Unit) {
    var adding by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val groups = LayoutStarters.groups
    Page("New layout", back) {
        for (group in groups) {
            section(
                "group:${group.kind}",
                if (group.kind == "desktops") "Multi app layouts" else "Single app layouts",
                if (group == groups.last()) "Added to this frame. You can change its settings, or which scenes wear it, afterwards." else null,
            ) {
                for (starter in group.items) {
                    StarterRow(starter, adding == starter.name, enabled = adding == null) {
                        adding = starter.name
                        scope.launch {
                            try {
                                model.addLayout(starter)?.join()
                                done()
                            } finally {
                                adding = null
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun StarterRow(starter: LayoutStarter, busy: Boolean, enabled: Boolean, add: () -> Unit) {
    val picture = remember(starter.name) {
        starter.image?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }?.asImageBitmap()
    }
    Row(
        Modifier.fillMaxWidth().clickable(enabled = enabled, onClickLabel = "Add ${starter.name}", onClick = add).padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val shape = RoundedCornerShape(8.dp)
        Box(Modifier.size(96.dp, 72.dp).clip(shape).background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
            if (picture != null) {
                Image(picture, null, Modifier.size(96.dp, 72.dp), contentScale = ContentScale.Crop)
            } else {
                Icon(painterResource(R.drawable.ic_layout), null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (busy) CircularProgressIndicator(Modifier.size(24.dp))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(starter.name, fontWeight = FontWeight.Medium)
            Text(
                starter.description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 3, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
