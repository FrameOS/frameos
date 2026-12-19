package net.frameos.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import net.frameos.kit.contracts.Accelerometer
import net.frameos.kit.contracts.ButtonBinding
import net.frameos.kit.contracts.ButtonBindings
import net.frameos.kit.contracts.FrameSound
import net.frameos.kit.contracts.Frontlight
import net.frameos.kit.contracts.SceneForm
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.services.Microphone
import net.frameos.kit.services.eventMap
import net.frameos.kit.services.eventMapLimit
import net.frameos.kit.services.saveEventMap

/** What the page edits: the rows the section writes, the rules it keeps as they are, and whether the board's own run. */
private data class ButtonMap(val bindings: List<ButtonBinding>, val others: List<JsonValue>, val usesPreset: Boolean)

/**
 * The frame's own button map ("Button actions", the SPA's section of the same
 * name): one press of one button or one swipe, and what it does, whatever
 * scene shows. Rules the section did not write are kept. The iOS app's
 * ButtonMapView.
 */
@Composable
fun ButtonMapScreen(app: AppModel, model: FrameModel, plane: PlaneKind, back: () -> Unit) {
    val frame = model.frame
    val service = app.service
    if (frame == null || service == null) {
        Missing("Button actions", false, "This frame is gone.", back)
        return
    }
    var map by rememberPageState("map") {
        val rules = service.eventMap(frame)
        if (rules == null) {
            ButtonMap(emptyList(), emptyList(), usesPreset = true)
        } else {
            val (bindings, others) = ButtonBindings.split(rules)
            ButtonMap(bindings, others, usesPreset = false)
        }
    }
    var changed by rememberPageState("changed") { false }
    var adding by rememberSaveable { mutableStateOf(false) }
    val limit = service.eventMapLimit(frame)
    val full = map.bindings.size + map.others.size >= limit
    val scenes = model.listedScenes

    Page("Button actions", back) {
        section(
            "rules", "Buttons and swipes",
            if (full) "This frame holds at most $limit rules." else "A bound press does its action whatever scene shows; the scene never hears it.",
        ) {
            if (map.usesPreset) {
                Text(
                    "This frame runs its board's own buttons. Add a row to set them here instead.",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            map.bindings.forEachIndexed { index, binding ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(ButtonBindings.gestureTitle(binding.gesture))
                        Text(
                            ButtonBindings.actionTitle(binding) { id -> scenes.firstOrNull { it.id == id }?.name },
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    IconButton(onClick = {
                        map = map.copy(bindings = map.bindings.filterIndexed { at, _ -> at != index })
                        changed = true
                    }) { Icon(painterResource(R.drawable.ic_delete), "Delete") }
                }
            }
            for (rule in map.others) {
                Text(ButtonBindings.describe(rule), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            TextButton(onClick = { adding = true }, enabled = !full) {
                Icon(painterResource(R.drawable.ic_add), null)
                Text("Add", Modifier.padding(start = 8.dp))
            }
        }
        section("save") {
            BusyButton(if (plane == PlaneKind.BACKEND) "Save & deploy" else "Save", Modifier.fillMaxWidth(), enabled = changed) {
                val rules = ButtonBindings.rules(map.bindings, map.others)
                app.launch("Save button actions", {
                    service.saveEventMap(frame, rules).also {
                        changed = false
                        map = map.copy(usesPreset = false)
                    }
                }) { app.reloadFrame(frame.id) }.join()
            }
        }
    }

    if (adding) {
        AddBindingSheet(
            scenes,
            voice = Microphone.present(frame, plane),
            triple = ButtonBindings.supportsTriplePress(frame, cloud = plane != PlaneKind.BACKEND),
            motion = Accelerometer.present(frame),
            light = Frontlight.present(frame),
            sound = FrameSound.present(frame, plane) &&
                ButtonBindings.supportsVolumeActions(frame, cloud = plane != PlaneKind.BACKEND),
            lockLook = ButtonBindings.supportsLockScreenLook(frame, cloud = plane != PlaneKind.BACKEND),
            dismiss = { adding = false },
        ) { binding ->
            map = map.copy(bindings = map.bindings + binding)
            changed = true
        }
    }
}

/** One new row: what it binds (a button, a swipe, a motion) and what it does. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddBindingSheet(
    scenes: List<InstalledScene>,
    voice: Boolean,
    triple: Boolean,
    motion: Boolean,
    light: Boolean,
    /**
     * The frame makes sounds (FrameSound.present) on a FrameOS that takes the
     * volume commands: a press may turn it up, down, set it or mute it.
     */
    sound: Boolean,
    /** The frame's FrameOS shows a lock screen scene. */
    lockLook: Boolean,
    dismiss: () -> Unit,
    add: (ButtonBinding) -> Unit,
) {
    /** 0 a button, 1 a swipe, 2 a motion of the frame. */
    var input by rememberSaveable { mutableIntStateOf(0) }
    var motionIndex by rememberSaveable { mutableIntStateOf(0) }
    var label by rememberSaveable { mutableStateOf("") }
    var press by rememberSaveable { mutableStateOf("longPress") }
    var edge by rememberSaveable { mutableStateOf("left") }
    var kind by rememberSaveable { mutableStateOf("nextScene") }
    var sceneId by rememberSaveable { mutableStateOf("") }
    // A Screen lock's look (docs/buttons.md "The screen lock"): the scene a
    // locked frame shows ("": the one it was locked on, faded). When the
    // lock's marks show is not asked: they are drawn where a rule says its
    // keys are, which only a preset's rule does, never one added here.
    var lockScene by rememberSaveable { mutableStateOf("") }
    // The volume a Set volume press sets.
    var volume by rememberSaveable { mutableIntStateOf(ButtonBindings.DEFAULT_SET_VOLUME) }
    // The Show scene's settings set here (the SPA's row of the scene's public
    // fields): a field left alone keeps the scene's own.
    var settings by remember { mutableStateOf(emptyMap<String, JsonValue>()) }
    val scene = scenes.firstOrNull { it.id == sceneId }
    val sceneFields = if (kind == "showScene" && scene != null) SceneForm.visiblePublicFields(scene.fields, listOf(settings)) else emptyList()
    val motions = remember { ButtonBindings.motionGestures() }
    val ready = !(input == 0 && label.isBlank()) && !(kind == "showScene" && sceneId.isEmpty())

    ModalBottomSheet(onDismissRequest = dismiss, sheetState = rememberWholeSheetState()) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 16.dp).navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = dismiss) { Text("Cancel") }
                Text("Add", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                TextButton(onClick = {
                    val gesture = when (input) {
                        2 -> motions[motionIndex]
                        1 -> ButtonBinding.Gesture.Edge(edge)
                        else -> ButtonBinding.Gesture.Button(label.trim(), press)
                    }
                    val state = if (kind == "showScene") SceneForm.applyState(sceneFields, settings) else emptyMap()
                    val locks = kind == "screenLock" && lockLook
                    add(
                        ButtonBinding(
                            gesture, kind, sceneId.takeIf { kind == "showScene" }, state,
                            lockScene = lockScene.takeIf { locks && it.isNotEmpty() },
                            volume = volume.takeIf { kind == "setVolume" },
                        ),
                    )
                    dismiss()
                }, enabled = ready) { Text("Add") }
            }

            Section("When") {
                val inputs = listOf("A button", "A swipe") + if (motion) listOf("A motion") else emptyList()
                SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                    inputs.forEachIndexed { index, words ->
                        SegmentedButton(
                            selected = input == index, onClick = { input = index },
                            shape = SegmentedButtonDefaults.itemShape(index, inputs.size),
                        ) { Text(words) }
                    }
                }
                when (input) {
                    2 -> ChoiceRow("Motion", motions.mapIndexed { index, gesture -> Choice(index, ButtonBindings.gestureTitle(gesture)) }, motionIndex) {
                        motionIndex = it
                    }
                    1 -> ChoiceRow(
                        "Swipe", ButtonBindings.screenEdges.map { Choice(it, ButtonBindings.gestureTitle(ButtonBinding.Gesture.Edge(it))) }, edge,
                    ) { edge = it }
                    else -> {
                        OutlinedTextField(
                            label, { label = it }, Modifier.fillMaxWidth(), singleLine = true,
                            label = { Text("Button label, as the frame names it (LEFT, KEY1…)") },
                        )
                        val presses = listOf(Choice("press", "Press"), Choice("doublePress", "Double press")) +
                            (if (triple) listOf(Choice("triplePress", "Triple press")) else emptyList()) +
                            Choice("longPress", "Long press")
                        ChoiceRow("Press", presses, press) { press = it }
                    }
                }
            }

            Section("Do") {
                val kinds = ButtonBindings.actionKinds + listOfNotNull("toggleLight".takeIf { light }) +
                    (if (sound) ButtonBindings.soundActionKinds else emptyList()) + listOfNotNull("showScene", "voiceChat".takeIf { voice })
                ChoiceRow("Action", kinds.map { Choice(it, ButtonBindings.actionTitles[it] ?: it) }, kind) { kind = it }
                if (kind == "setVolume") VolumeRow("Volume", volume) { volume = it }
                if (kind == "showScene") {
                    ChoiceRow("Scene", listOf(Choice("", "Choose")) + scenes.map { Choice(it.id, it.name) }, sceneId) {
                        sceneId = it
                        settings = emptyMap()
                    }
                }
                if (kind == "screenLock" && lockLook) {
                    ChoiceRow(
                        "Lock screen",
                        listOf(Choice("", "The scene it was locked on, faded")) +
                            scenes.filter { !it.isLayout }.map { Choice(it.id, it.name) },
                        lockScene,
                    ) { lockScene = it }
                }
            }

            if (sceneFields.isNotEmpty()) {
                Section("Show it with", "A field left alone keeps the scene's own value.") {
                    SceneFields(
                        sceneFields,
                        value = { settings[it.name] ?: it.defaultValue ?: JsonValue.Null },
                        onChange = { field, value -> settings = settings + (field.name to value) },
                    )
                    if (settings.isNotEmpty()) TextButton(onClick = { settings = emptyMap() }) { Text("Keep the scene's own values") }
                }
            }
        }
    }
}
