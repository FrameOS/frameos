package net.frameos.app

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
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
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.min
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.DeployProgress
import net.frameos.kit.contracts.DeployProgressView
import net.frameos.kit.contracts.FrameReleases
import net.frameos.kit.contracts.FrameStatus
import net.frameos.kit.contracts.FrameTime
import net.frameos.kit.contracts.FrameUpdate
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.models.ScenePreview
import net.frameos.kit.services.deploy
import net.frameos.kit.services.offersDisplayPower
import net.frameos.kit.services.offersFiles
import net.frameos.kit.services.offersSchedule
import net.frameos.kit.services.reboot
import net.frameos.kit.services.render
import net.frameos.kit.services.restart
import net.frameos.kit.services.sceneImage
import net.frameos.kit.services.setDisplay
import net.frameos.kit.services.thinClientNote
import net.frameos.kit.services.updateFirmware

/** The web's words for the update button (FrameDeployPlanDrawer.tsx). */
object UpdateWords {
    fun button(frame: Frame): String {
        val what = if (frame.isEmbedded) "firmware" else "FrameOS"
        if (updating(frame)) return "Updating $what"
        return if (FrameStatus.upgradeIsQueued(frame)) "Update queued" else "Update $what"
    }

    /** FrameOS itself is on its way, not just scenes or settings. */
    fun updating(frame: Frame): Boolean {
        if (FrameStatus.firmwareUpdate(frame)?.kind == FrameStatus.FirmwareUpdateProgress.Kind.RUNNING) return true
        val deploy = DeployProgress.view(frame) ?: return false
        return deploy.status == DeployProgressView.Status.RUNNING && deploy.kind in setOf("firmware", "upgrade", "linux_full")
    }

    fun detail(frame: Frame, offer: FrameReleases.Offer): String = buildList {
        add("This frame runs ${offer.from}.")
        offer.notice?.let(::add)
        if (offer.verb == FrameUpdate.Verb.FULL_DEPLOY) add("Scenes and settings waiting for a deploy go with it.")
        if (FrameStatus.upgradeIsQueued(frame)) add("It downloads the update when it next checks in.")
    }.joinToString(" ")
}

/**
 * A frame's page: its picture, what it is doing and the buttons for it, the
 * update waiting, its scenes (which one shows, Activate, each one's page),
 * its layouts, what waits for the frame, the pages of its settings, files,
 * logs and metrics, and what it is. The iOS app's FrameDetailView.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FrameScreen(
    app: AppModel,
    model: FrameModel,
    plane: PlaneKind,
    planeLabel: String,
    open: (Screen) -> Unit,
    back: () -> Unit,
    gone: () -> Unit,
) {
    val frame = model.frame
    var renaming by remember { mutableStateOf(false) }
    var asking by rememberSaveable { mutableStateOf<String?>(null) }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(frame?.displayName.orEmpty(), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = back) { Icon(painterResource(R.drawable.ic_arrow_back), "Back") } },
                actions = {
                    if (frame != null) {
                        MoreMenu(
                            model, frame, plane,
                            displayPower = app.service?.offersDisplayPower(frame) ?: !frame.isEmbedded,
                            rename = { renaming = true }, ask = { asking = it },
                        )
                    }
                },
            )
        },
    ) { insets ->
        if (frame == null) {
            Box(Modifier.fillMaxSize().padding(insets), contentAlignment = Alignment.Center) { Text("This frame is gone") }
            return@Scaffold
        }
        val scope = rememberCoroutineScope()
        var reloading by remember { mutableStateOf(false) }
        PullToRefreshBox(
            isRefreshing = reloading,
            onRefresh = {
                reloading = true
                scope.launch {
                    model.reload()
                    reloading = false
                }
            },
            modifier = Modifier.fillMaxSize().padding(insets),
        ) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
                // Two columns whenever the page is wider than tall and wide enough
                // (a tablet, a phone on its side): one column there put the scenes
                // under a picture the screen's height.
                val twoColumns = maxWidth >= 840.dp && maxWidth > maxHeight
                val pictureMax = if (twoColumns) maxOf(120.dp, min(maxHeight * 0.62f, maxHeight - 250.dp)) else maxHeight * 0.55f
                val leftWidth = min(maxWidth * 0.48f, 680.dp)
                val top: @Composable () -> Unit = { Top(app, model, frame, plane, pictureMax, open) { asking = it } }
                if (twoColumns) {
                    Row(Modifier.fillMaxSize()) {
                        Column(
                            Modifier.width(leftWidth).fillMaxHeight().verticalScroll(rememberScrollState())
                                .padding(20.dp),
                        ) { top() }
                        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(20.dp)) {
                            sections(app, model, frame, plane, planeLabel, open) { asking = it }
                        }
                    }
                } else {
                    LazyColumn(
                        Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(vertical = 12.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        item(key = "top") { Box(Modifier.readableWidth()) { top() } }
                        sections(app, model, frame, plane, planeLabel, open) { asking = it }
                    }
                }
            }
        }
    }
    if (frame != null) {
        Questions(model, frame, plane, asking, done = { asking = null }, gone = gone)
        if (renaming) NameDialog("Rename frame", frame.name, "Rename", dismiss = { renaming = false }) { model.rename(it) }
    }
}

/** The picture, what the frame is doing, and the buttons: the top of the page, or its left column. */
@Composable
private fun Top(app: AppModel, model: FrameModel, frame: Frame, plane: PlaneKind, pictureMax: Dp, open: (Screen) -> Unit, ask: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
        FramePicture(
            app, frame,
            Modifier.clickable(onClickLabel = "Fetch the picture the frame shows now") { model.freshPicture() },
            fresh = model.freshPictures,
            maxHeight = pictureMax,
        )
        FrameStatusLine(app, frame, plane, open, model.scenes.map { it.scene }, model.states.activeSceneId)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            val tile = Modifier.weight(1f)
            ActionTile("Render", R.drawable.ic_refresh, tile) {
                model.run("Render") { service, it -> service.render(it) }?.join()
                model.freshPicture()
            }
            ActionTile("Restart", R.drawable.ic_restart, tile) { model.run("Restart") { service, it -> service.restart(it) }?.join() }
            if (plane == PlaneKind.BACKEND) {
                ActionTile("Deploy", R.drawable.ic_upload, tile) { model.run("Deploy") { service, it -> service.deploy(it) }?.join() }
            }
            ActionTile("Reboot", R.drawable.ic_power, tile) { ask(ASK_REBOOT) }
        }
    }
}

private fun LazyListScope.sections(
    app: AppModel,
    model: FrameModel,
    frame: Frame,
    plane: PlaneKind,
    planeLabel: String,
    open: (Screen) -> Unit,
    ask: (String) -> Unit,
) {
    app.releases?.offer(frame)?.let { offer ->
        section("update", "Update available") {
            Text("FrameOS ${offer.to}", style = MaterialTheme.typography.titleMedium)
            Text(UpdateWords.detail(frame, offer), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            FrameStatus.firmwareUpdate(frame)?.takeIf { it.kind == FrameStatus.FirmwareUpdateProgress.Kind.FAILED }?.let {
                Text(it.title, style = MaterialTheme.typography.bodySmall, color = StatusColors.warn)
            }
            Button(
                onClick = { model.run("Update") { service, it -> service.updateFirmware(it) } },
                enabled = !FrameUpdate.inFlight(frame),
            ) { Text(UpdateWords.button(frame)) }
        }
    }

    if (plane == PlaneKind.CLOUD && frame.status == "pending") {
        section("pending", "Waiting for you") {
            Text("This frame joined with a claim code and waits for you to confirm it is yours.")
            Button(onClick = { model.confirm() }) { Text("Confirm frame") }
        }
    }

    model.deviceScenes?.let { brought ->
        section("device-scenes", "Scenes on the frame") {
            val names = if (brought.names.isEmpty()) "" else ": " + brought.names.take(5).joinToString(", ")
            Text("The frame has ${brought.count} scene${if (brought.count == 1) "" else "s"} of its own$names. Import them to keep them on its list.")
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { model.resolveDeviceScenes(importThem = true) }) { Text("Import") }
                OutlinedButton(onClick = { model.resolveDeviceScenes(importThem = false) }) { Text("Leave them") }
            }
        }
    }

    ScenePreview.of(frame.scenePreview)?.let { preview ->
        section("preview", "Preview") {
            val source = when (preview.source) {
                "voice" -> "voice chat"
                "panel" -> "the frame's Scene store"
                else -> "preview"
            }
            Text(preview.name, style = MaterialTheme.typography.titleMedium)
            Text(
                "Shown for now ($source). It is on no list: install it to keep it.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { model.installPreview() }) { Text("Install") }
                OutlinedButton(onClick = { ask(ASK_DISCARD) }) { Text("Discard") }
            }
        }
    }

    section("scenes", "Scenes") {
        when {
            model.scenesLoading && model.scenes.isEmpty() -> CircularProgressIndicator(Modifier.size(24.dp))
            model.scenesError != null -> Text(model.scenesError.orEmpty(), color = StatusColors.warn)
            model.listedScenes.isEmpty() -> Text("No scenes on this frame yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    for (scene in model.listedScenes) {
        item(key = "scene:${scene.id}") {
            Box(Modifier.readableWidth()) { SceneRow(app, model, frame, scene) { open(Screen.ScenePage(frame.id, scene.id)) } }
        }
    }
    row("add-scene") { LinkRow("Add scene", R.drawable.ic_add) { open(Screen.FramePart(frame.id, Screen.Part.ADD_SCENE)) } }
    row("generate-scene") {
        LinkRow("Generate scene", R.drawable.ic_sparkles, "Open AI chat for this frame") { open(Screen.Chat(null, frame.id, generating = true)) }
    }

    if (model.layouts.isNotEmpty()) layoutsSection(model, open)

    if (model.commands.isNotEmpty()) {
        val asleep = FrameStatus.checkin(frame)?.kind == FrameStatus.Checkin.Kind.SLEEPING
        section("commands", "Waiting for the frame", if (asleep) "The frame is asleep; it takes these when it wakes." else null) {
            for (command in model.commands) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(command.label)
                        Text(
                            listOfNotNull(
                                if (command.status == "sent") "sent, not confirmed" else "waiting",
                                FrameTime.relative(command.createdAt),
                            ).joinToString(" · "),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    TextButton(onClick = { model.cancel(command) }) { Text("Cancel") }
                }
            }
        }
    }

    // A Pico on the cloud: why there is no Schedule and no Files.
    section("pages", footer = app.service?.thinClientNote(frame)) {
        val part = { part: Screen.Part -> open(Screen.FramePart(frame.id, part)) }
        val service = app.service
        LinkRow("Settings", R.drawable.ic_tune) { part(Screen.Part.SETTINGS) }
        if (service?.offersSchedule(frame) != false) LinkRow("Schedule", R.drawable.ic_calendar) { part(Screen.Part.SCHEDULE) }
        LinkRow("Button actions", R.drawable.ic_gamepad) { part(Screen.Part.BUTTONS) }
        if (hasMicrophone(frame, plane)) LinkRow("Voice chat", R.drawable.ic_mic) { part(Screen.Part.VOICE) }
        if (service?.offersFiles(frame) != false) LinkRow("Files", R.drawable.ic_folder) { open(Screen.FilesPage(frame.id, "")) }
        LinkRow("Logs", R.drawable.ic_logs) { part(Screen.Part.LOGS) }
        LinkRow("Metrics", R.drawable.ic_chart) { part(Screen.Part.METRICS) }
        LinkRow("Ask AI about this frame", R.drawable.ic_sparkles) { open(Screen.Chat(null, frame.id)) }
    }

    section("about", "About") {
        Fact("Device", deviceWords(frame))
        val width = frame.width
        val height = frame.height
        if (width != null && height != null) {
            val rotated = frame.rotate?.takeIf { it != 0 }?.let { " · rotated $it°" }.orEmpty()
            Fact("Size", "$width × $height$rotated")
        }
        FrameUpdate.runningVersion(frame, plane)?.let { Fact("FrameOS", it) }
        Fact("Control plane", planeLabel)
    }
    item(key = "end") { Box(Modifier.padding(bottom = 24.dp)) }
}

private fun deviceWords(frame: Frame): String {
    frame.hardware["board"].string?.takeIf { it.isNotEmpty() }?.let { return it }
    (frame.device ?: frame.hardware["device"].string)?.takeIf { it.isNotEmpty() }?.let { return it }
    if (frame.isPico) return "Raspberry Pi Pico"
    return if (frame.isEmbedded) "ESP32" else frame.mode ?: "Raspberry Pi"
}

/** A scene on the frame's list: its last picture, its name, what is up with it, and Activate; a tap opens its page. */
@Composable
private fun SceneRow(app: AppModel, model: FrameModel, frame: Frame, scene: InstalledScene, open: () -> Unit) {
    val active = model.isActive(scene)
    val service = app.service
    Row(
        Modifier.fillMaxWidth().clickable(onClickLabel = "Open ${scene.name}", onClick = open).padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val shape = RoundedCornerShape(6.dp)
        RemoteImage(
            key = "scene:${frame.id}:${scene.id}:${app.imageVersions[frame.id] ?: 0}",
            load = { service?.sceneImage(frame, scene.id) ?: throw ApiError(0, "Signed out.") },
            modifier = Modifier.size(56.dp, 42.dp).clip(shape),
            contentScale = ContentScale.Crop,
        ) {
            Box(Modifier.size(56.dp, 42.dp).clip(shape).background(MaterialTheme.colorScheme.surfaceVariant))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(scene.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (active) Tag("showing", StatusColors.good)
                if (scene.updateAvailable) Tag("update", StatusColors.busy)
                if (scene.missingSettingsGroups.isNotEmpty()) Tag("needs keys", StatusColors.warn)
                if (scene.isDefault) Tag("on boot", StatusColors.idle)
            }
        }
        if (!active) TextButton(onClick = { model.activate(scene) }) { Text("Activate") }
    }
}

private const val ASK_REBOOT = "reboot"
private const val ASK_DISCARD = "discard"
private const val ASK_DELETE = "delete"

@Composable
private fun MoreMenu(
    model: FrameModel,
    frame: Frame,
    plane: PlaneKind,
    /** The screen can be turned on and off from here (the kit's offersDisplayPower). */
    displayPower: Boolean,
    rename: () -> Unit,
    ask: (String) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }) { Icon(painterResource(R.drawable.ic_more_vert), "More") }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            DropdownMenuItem(text = { Text("Rename") }, onClick = {
                open = false
                rename()
            })
            // A full deploy has its own entry below ("Deploy FrameOS, scenes & settings").
            val verb = FrameUpdate.verb(frame, plane)
            if (verb != null && verb != FrameUpdate.Verb.FULL_DEPLOY) {
                DropdownMenuItem(
                    text = { Text(UpdateWords.button(frame)) },
                    enabled = !FrameUpdate.inFlight(frame),
                    onClick = {
                        open = false
                        model.run("Update") { service, it -> service.updateFirmware(it) }
                    },
                )
            }
            if (displayPower) {
                DropdownMenuItem(text = { Text("Turn screen on") }, onClick = {
                    open = false
                    model.run("Screen on") { service, it -> service.setDisplay(it, on = true) }
                })
                DropdownMenuItem(text = { Text("Turn screen off") }, onClick = {
                    open = false
                    model.run("Screen off") { service, it -> service.setDisplay(it, on = false) }
                })
            }
            if (plane == PlaneKind.BACKEND) {
                DropdownMenuItem(text = { Text("Deploy FrameOS, scenes & settings") }, onClick = {
                    open = false
                    model.run("Deploy") { service, it -> service.deploy(it, full = true) }
                })
            }
            HorizontalDivider()
            DropdownMenuItem(
                text = { Text("Delete frame", color = MaterialTheme.colorScheme.error) },
                onClick = {
                    open = false
                    ask(ASK_DELETE)
                },
            )
        }
    }
}

private class Question(val title: String, val text: String, val button: String, val action: () -> Unit)

/** The questions before what cannot be undone. */
@Composable
private fun Questions(model: FrameModel, frame: Frame, plane: PlaneKind, asking: String?, done: () -> Unit, gone: () -> Unit) {
    val question = when (asking) {
        ASK_REBOOT -> Question(
            "Reboot ${frame.displayName}?", "The whole device restarts. It is back in a minute or two.", "Reboot",
        ) { model.run("Reboot") { service, it -> service.reboot(it) } }
        ASK_DISCARD -> Question(
            "Discard the preview?", "A discarded preview is gone for good: no list holds it.", "Discard",
        ) { model.discardPreview() }
        ASK_DELETE -> Question(
            "Delete ${frame.displayName}?",
            if (plane == PlaneKind.CLOUD) {
                "The frame is removed from your account and stops talking to FrameOS Cloud."
            } else {
                "The frame, its logs and images are removed from this backend. The device keeps running what it has."
            },
            "Delete frame",
        ) { model.delete(gone) }
        else -> return
    }
    ConfirmDialog(question.title, question.text, question.button, done, question.action)
}
