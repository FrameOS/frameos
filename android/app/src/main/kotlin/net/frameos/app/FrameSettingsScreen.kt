package net.frameos.app

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.time.ZoneId
import net.frameos.kit.contracts.EpaperWaveforms
import net.frameos.kit.contracts.FrameSound
import net.frameos.kit.contracts.RenderMode
import net.frameos.kit.contracts.RenderOnServer
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.int
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame
import net.frameos.kit.services.Microphone
import net.frameos.kit.services.VoicePermissions
import net.frameos.kit.services.cpuMode
import net.frameos.kit.services.cpuModeChoice
import net.frameos.kit.services.editableSettings
import net.frameos.kit.services.epaperWaveform
import net.frameos.kit.services.epaperWaveformChoice
import net.frameos.kit.services.epaperWaveformOptions
import net.frameos.kit.services.inputGain
import net.frameos.kit.services.inputRoute
import net.frameos.kit.services.lanAccess
import net.frameos.kit.services.microphoneChoice
import net.frameos.kit.services.microphoneOff
import net.frameos.kit.services.muted
import net.frameos.kit.services.offersLanAccess
import net.frameos.kit.services.renderMode
import net.frameos.kit.services.renderOnServerChoice
import net.frameos.kit.services.saveSettings
import net.frameos.kit.services.saveVoicePermissions
import net.frameos.kit.services.setLanAccess
import net.frameos.kit.services.setServiceSettings
import net.frameos.kit.services.setTelemetry
import net.frameos.kit.services.showLanAccessCode
import net.frameos.kit.services.soundChoice
import net.frameos.kit.services.soundRoute
import net.frameos.kit.services.volume

/** The zones a phone knows, as the frame names them: regions, and UTC. */
private val timeZones: List<String> by lazy {
    ZoneId.getAvailableZoneIds().filter { '/' in it && !it.startsWith("Etc/") && !it.startsWith("SystemV/") }.sorted() + "UTC"
}

/**
 * The frame's settings a phone edits (the SPA's settings panel, the part that
 * is not hardware wiring). On the cloud only the keys this frame's profile and
 * firmware take are drawn (docs/cloud-frames-contract.json); on a backend,
 * Save also deploys them. The iOS app's FrameSettingsView.
 */
@Composable
fun FrameSettingsScreen(app: AppModel, model: FrameModel, plane: PlaneKind, open: (Screen) -> Unit, back: () -> Unit) {
    val frame = model.frame
    val service = app.service
    if (frame == null || service == null) {
        Missing("Settings", false, "This frame is gone.", back)
        return
    }
    var name by rememberPageState("name") { frame.name }
    var edits by rememberPageState("edits") { emptyMap<String, JsonValue>() }
    val keys = service.editableSettings(frame)
    fun current(key: String): JsonValue? = edits[key] ?: frame[key].nonNull
    fun edit(key: String, value: JsonValue) {
        edits = edits + (key to value)
    }

    Page("Settings", back) {
        section("name", "Name") {
            OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), label = { Text("Name") }, singleLine = true)
            val trimmed = name.trim()
            if (trimmed.isNotEmpty() && trimmed != frame.name) {
                BusyButton("Rename", kind = ButtonKind.OUTLINED) { model.rename(trimmed)?.join() }
            }
        }

        section("display", "Display") {
            if ("render_scale" in keys) {
                val scales = listOf(Choice(0.0, "Automatic")) + listOf(1.0, 1.5, 2.0, 3.0).map { Choice(it, "${JsonValue.formatNumber(it)}×") }
                ChoiceRow("Render scale", scales, current("render_scale").double ?: 0.0) { edit("render_scale", JsonValue.Num(it)) }
            }
            if ("rotate" in keys) {
                ChoiceRow("Rotation", listOf(0, 90, 180, 270).map { Choice(it, "$it°") }, current("rotate").int ?: 0) {
                    edit("rotate", JsonValue.Num(it.toDouble()))
                }
            }
            if ("scaling_mode" in keys) {
                ChoiceRow(
                    "Scaling",
                    listOf(Choice("contain", "Contain"), Choice("cover", "Cover"), Choice("stretch", "Stretch"), Choice("center", "Center")),
                    current("scaling_mode").string ?: "contain",
                ) { edit("scaling_mode", JsonValue.Str(it)) }
            }
            if ("flip" in keys) {
                ChoiceRow(
                    "Flip",
                    listOf(Choice("", "None"), Choice("horizontal", "Horizontal"), Choice("vertical", "Vertical"), Choice("both", "Both")),
                    current("flip").string.orEmpty(),
                ) { edit("flip", JsonValue.Str(it)) }
            }
        }

        section("behavior", "Behavior") {
            if ("timezone" in keys) {
                val zone = current("timezone").string.orEmpty()
                // The frame's own zone even when this phone does not list it.
                val zones = listOf(Choice("", "Not set")) +
                    (if (zone.isNotEmpty() && zone !in timeZones) listOf(Choice(zone, zone)) else emptyList()) +
                    timeZones.map { Choice(it, it) }
                ChoiceRow("Time zone", zones, zone) { edit("timezone", JsonValue.Str(it)) }
            }
            if ("frame_settings_on_screen" in keys) {
                SwitchRow("Settings on the frame's screen", current("frame_settings_on_screen").bool ?: true) {
                    edit("frame_settings_on_screen", JsonValue.Bool(it))
                }
            }
            if ("debug" in keys) SwitchRow("Debug logging", current("debug").bool ?: false) { edit("debug", JsonValue.Bool(it)) }
        }

        val sleeps = "deep_sleep" in keys || "deep_sleep_on_battery" in keys
        if (sleeps) {
            section("sleep", "Power", "A sleeping frame takes changes when it wakes.") {
                if ("deep_sleep" in keys) {
                    SwitchRow("Sleep between renders", current("deep_sleep").bool ?: false) { edit("deep_sleep", JsonValue.Bool(it)) }
                }
                if ("deep_sleep_on_battery" in keys) {
                    SwitchRow("Sleep when on battery", current("deep_sleep_on_battery").bool ?: false) {
                        edit("deep_sleep_on_battery", JsonValue.Bool(it))
                    }
                }
                if ("wake_check_seconds" in keys) {
                    NumberRow("Check in every (seconds)", current("wake_check_seconds").string.orEmpty()) {
                        edit("wake_check_seconds", it.toDoubleOrNull()?.let { seconds -> JsonValue.Num(seconds) } ?: JsonValue.Str(it))
                    }
                }
            }
        }

        val render = service.renderOnServerChoice(frame)
        if (render != null) {
            val mode = RenderOnServer.normalize(edits["render_mode"]) ?: service.renderMode(frame)
            val footer = render.disabledReason
                ?: if (mode == RenderMode.REMOTE && render.note != null) render.explanation + "\n\n" + render.note else render.explanation
            section("render", if (sleeps) null else "Power", footer) {
                ChoiceRow(
                    "Render scenes",
                    listOf(Choice(RenderMode.LOCAL, "On the frame (default)"), Choice(RenderMode.REMOTE, render.remoteLabel)),
                    mode, enabled = render.disabledReason == null,
                ) { edit("render_mode", JsonValue.Str(it.wire)) }
            }
        }

        val cpu = service.cpuModeChoice(frame)
        if (cpu != null) {
            val heading = when {
                cpu.linux -> "Processor"
                !sleeps && render == null -> "Power"
                else -> null
            }
            section("cpu", heading, cpu.disabledReason ?: cpu.text) {
                ChoiceRow(
                    "Processor speed", cpu.choices.map { Choice(it.value, it.label) },
                    edits["cpu_mode"].string ?: service.cpuMode(frame), enabled = cpu.disabledReason == null,
                ) { edit("cpu_mode", JsonValue.Str(it)) }
                cpu.reported?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
        }

        // The frame's sound (docs/audio.md), edited under the cloud's names; a
        // backend keeps them in device_config (saveSettings moves them there).
        val sound = service.soundChoice(frame)
        if (sound != null) {
            val enabled = sound.disabledReason == null
            section("sound", "Sound", sound.text) {
                VolumeRow("Volume", edits["volume"]?.let { FrameSound.volume(it) } ?: service.volume(frame), enabled) {
                    edit("volume", JsonValue.Num(it.toDouble()))
                }
                SwitchRow("Mute", edits["muted"].strictBool ?: service.muted(frame), enabled) { edit("muted", JsonValue.Bool(it)) }
                if (sound.linux) {
                    val (media, feedback) = edits["sound_route"]?.let { FrameSound.route(it) } ?: service.soundRoute(frame)
                    // The route goes whole: the inputs chosen stay.
                    val (record, voice) = edits["sound_route"]?.let { FrameSound.inputRoute(it) } ?: service.inputRoute(frame)
                    fun route(media: String, feedback: String) =
                        edit("sound_route", FrameSound.wholeRoute(media, feedback, record, voice))
                    ChoiceRow(
                        "Media plays on", FrameSound.choices(sound.outputs, media, "media").map { Choice(it.value, it.label) },
                        media, enabled = enabled,
                    ) { route(it, feedback) }
                    ChoiceRow(
                        "Signals sound on",
                        FrameSound.choices(sound.outputs, feedback, "feedback").map { Choice(it.value, it.label) },
                        feedback, enabled = enabled,
                    ) { route(media, it) }
                }
            }
        }

        // The microphone (docs/audio.md "Inputs"), where the frame hears.
        val microphone = service.microphoneChoice(frame)
        if (microphone != null) {
            val enabled = microphone.disabledReason == null
            section("microphone", "Microphone", microphone.text) {
                SwitchRow("Microphone off", edits["microphone_off"].strictBool ?: service.microphoneOff(frame), enabled) {
                    edit("microphone_off", JsonValue.Bool(it))
                }
                GainRow("Input gain", edits["input_gain"]?.let { FrameSound.gain(it) } ?: service.inputGain(frame), enabled) {
                    edit("input_gain", JsonValue.Num(it.toDouble()))
                }
                if (microphone.linux) {
                    val (media, feedback) = edits["sound_route"]?.let { FrameSound.route(it) } ?: service.soundRoute(frame)
                    val (record, voice) = edits["sound_route"]?.let { FrameSound.inputRoute(it) } ?: service.inputRoute(frame)
                    fun route(record: String, voice: String) =
                        edit("sound_route", FrameSound.wholeRoute(media, feedback, record, voice))
                    ChoiceRow(
                        "Record from",
                        FrameSound.inputChoices(microphone.inputs, record, "record").map { Choice(it.value, it.label) },
                        record, enabled = enabled,
                    ) { route(it, voice) }
                    ChoiceRow(
                        "Voice chat hears",
                        FrameSound.inputChoices(microphone.inputs, voice, "voice").map { Choice(it.value, it.label) },
                        voice, enabled = enabled,
                    ) { route(record, it) }
                }
            }
        }

        val wave = service.epaperWaveformChoice(frame)
        if (wave != null) {
            val picked = edits["epaper_waveform"].string ?: service.epaperWaveform(frame)
            section("waveform", "E-paper", wave.text(picked)) {
                ChoiceRow(
                    "Waveform",
                    wave.options.map { Choice(it.id, if (it.isStock) "${it.title} (the panel's own)" else "${it.title} (experimental)") },
                    picked, enabled = wave.disabledReason == null,
                ) { edit("epaper_waveform", JsonValue.Str(it)) }
                val chosen = EpaperWaveforms.waveform(picked)
                if (!chosen.isStock) {
                    Text(EpaperWaveforms.risk, color = StatusColors.bad, fontWeight = FontWeight.Bold)
                    // Whose work it is, right under the risk.
                    val uri = LocalUriHandler.current
                    LinkRow(chosen.credit.work) { uri.openUri(chosen.credit.url) }
                    LinkRow("by ${chosen.credit.author}") { uri.openUri(chosen.credit.authorUrl) }
                    // The frame alone reads the options: one text field, nothing checked here
                    // (saveSettings trims them, and leaves the stored ones when the panel's own is saved).
                    OutlinedTextField(
                        edits["epaper_waveform_options"].string ?: service.epaperWaveformOptions(frame),
                        { edit("epaper_waveform_options", JsonValue.Str(EpaperWaveforms.optionsInput(it))) },
                        Modifier.fillMaxWidth(), enabled = wave.disabledReason == null,
                        label = { Text("Options") }, placeholder = { Text(chosen.optionsText) }, singleLine = true,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                    )
                    Text(
                        EpaperWaveforms.optionsHelp(chosen),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        if (plane == PlaneKind.CLOUD) {
            section("link", "Link to FrameOS Cloud", "Changing what the frame sends restarts FrameOS on it.") {
                if (service.offersLanAccess(frame)) {
                    val lan = service.lanAccess(frame)
                    LinkRow("Local network access", detail = lan?.let { if (it) "on" else "off" } ?: "not reported") {
                        open(Screen.FramePart(frame.id, Screen.Part.LAN_ACCESS))
                    }
                }
                frame["service_settings_enabled"].strictBool?.let { enabled ->
                    SwitchRow("Scenes may use your API keys", enabled) { value ->
                        app.launch("API keys", {
                            service.setServiceSettings(frame, value)
                            app.reloadFrame(frame.id)
                            ActionOutcome.done("Saved.")
                        })
                    }
                }
                frame["telemetry_enabled"].strictBool?.let { enabled ->
                    SwitchRow("Send logs and metrics", enabled) { value ->
                        app.launch("Logs and metrics", {
                            service.setTelemetry(frame, value)
                            app.reloadFrame(frame.id)
                            ActionOutcome.done("Saved.")
                        })
                    }
                }
            }
        }

        section("save", footer = "Wiring, drivers, the network and the rest are in the web workspace.") {
            BusyButton(if (plane == PlaneKind.BACKEND) "Save & deploy" else "Save", Modifier.fillMaxWidth(), enabled = edits.isNotEmpty()) {
                val changes = edits
                app.launch("Save", {
                    service.saveSettings(frame, changes).also { edits = emptyMap() }
                }) { app.reloadFrame(frame.id) }.join()
            }
        }
    }
}

/** A number setting: the label, and a short field for it. */
@Composable
private fun NumberRow(label: String, text: String, onChange: (String) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f))
        OutlinedTextField(
            text, onChange, Modifier.width(120.dp), placeholder = { Text("0") }, singleLine = true,
            textStyle = MaterialTheme.typography.bodyLarge.copy(textAlign = TextAlign.End),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        )
    }
}

/**
 * Local network access on a cloud frame (docs/lan-access.md): on needs the
 * code the frame draws on its panel, off is free.
 */
@Composable
fun LanAccessScreen(app: AppModel, model: FrameModel, back: () -> Unit) {
    val frame = model.frame
    val service = app.service
    if (frame == null || service == null) {
        Missing("Local network access", false, "This frame is gone.", back)
        return
    }
    var codeShown by rememberPageState("shown") { false }
    var queued by rememberPageState("queued") { false }
    var code by rememberPageState("code") { "" }
    val enabled = service.lanAccess(frame)
    Page("Local network access", back) {
        section(
            "now",
            footer = "When it is on, scenes may reach your home network: Home Assistant, a NAS, anything at 192.168.x.x. " +
                "Keep it off unless a scene needs it.",
        ) {
            Fact("Now", enabled?.let { if (it) "on" else "off" } ?: "not reported by this frame")
        }
        if (enabled == true) {
            section("off") {
                BusyButton("Turn off", kind = ButtonKind.DESTRUCTIVE) {
                    app.launch("Local network access", { service.setLanAccess(frame, enabled = false) }) { app.reloadFrame(frame.id) }.join()
                }
            }
        } else {
            section("on", footer = "Turning it on needs someone at the frame: it draws a code on its screen.") {
                if (!codeShown) {
                    BusyButton("Turn on", kind = ButtonKind.OUTLINED) {
                        try {
                            queued = !service.showLanAccessCode(frame)
                            codeShown = true
                        } catch (error: ApiError) {
                            app.show(error.message, Notice.Tone.FAILURE)
                        }
                    }
                } else {
                    Text(if (queued) "The frame shows a code when it next checks in." else "The frame shows a six-digit code now.")
                    OutlinedTextField(
                        code, { code = it.filter(Char::isDigit).take(6) }, Modifier.fillMaxWidth(),
                        label = { Text("Code from the frame") }, singleLine = true,
                        textStyle = MaterialTheme.typography.titleLarge,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                    )
                    BusyButton("Confirm", enabled = code.length >= 6) {
                        app.launch("Local network access", { service.setLanAccess(frame, enabled = true, code = code) }) {
                            app.reloadFrame(frame.id)
                        }.join()
                    }
                }
            }
        }
    }
}

/** What the voice chat may do on this frame (four switches, all on by default). */
@Composable
fun VoiceScreen(app: AppModel, model: FrameModel, plane: PlaneKind, back: () -> Unit) {
    val frame = model.frame
    if (frame == null) {
        Missing("Voice chat", false, "This frame is gone.", back)
        return
    }
    var permissions by rememberPageState("permissions") { VoicePermissions.of(frame, plane) }
    Page("Voice chat", back) {
        section("switches", footer = "Hold the frame's voice key and talk: these decide what the AI may do there.") {
            for (permission in VoicePermissions.Permission.entries) {
                SwitchRow(permission.title, permissions.allows(permission)) { allowed ->
                    val changed = permissions.with(permission, allowed)
                    permissions = changed
                    app.quietly("Could not save") {
                        val service = app.service ?: return@quietly
                        service.saveVoicePermissions(app.frame(frame.id) ?: frame, changed)
                        app.reloadFrame(frame.id)
                    }
                }
            }
        }
    }
}

/** Whether the frame page offers Voice chat: a frame with a microphone. */
fun hasMicrophone(frame: Frame, plane: PlaneKind): Boolean = Microphone.present(frame, plane)
