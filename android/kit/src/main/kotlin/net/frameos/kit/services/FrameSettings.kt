package net.frameos.kit.services

import java.time.DateTimeException
import java.time.Instant
import java.time.ZoneId
import java.util.UUID
import net.frameos.kit.contracts.ButtonBindings
import net.frameos.kit.contracts.CloudSettingsContract
import net.frameos.kit.contracts.EpaperWaveform
import net.frameos.kit.contracts.EpaperWaveforms
import net.frameos.kit.contracts.FrameSound
import net.frameos.kit.contracts.MicrophoneChoice
import net.frameos.kit.contracts.RenderMode
import net.frameos.kit.contracts.RenderOnServer
import net.frameos.kit.contracts.SoundChoice
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.array
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame

/** A schedule entry (`frame.schedule.events`, both planes). */
data class ScheduleEvent(val raw: Map<String, JsonValue>) {
    val id: String get() = raw["id"].string.orEmpty()
    val hour: Int get() = raw["hour"].int ?: 0
    val minute: Int get() = raw["minute"].int ?: 0

    /** 0 every day, 1–7 Monday–Sunday, 8 weekdays, 9 weekends. */
    val weekday: Int get() = raw["weekday"].int ?: 0
    val event: String get() = raw["event"].string ?: "setCurrentScene"
    val sceneId: String? get() = raw["payload"]["sceneId"].string
    val disabled: Boolean get() = raw["disabled"].bool == true

    /** Which entries are one loop, the whole round and this entry's place in it, in minutes (docs/schedule.md). */
    val loop: String? get() = raw["loop"].string
    val every: Int get() = raw["every"].int ?: 0
    val at: Int get() = raw["at"].int ?: 0

    /** The same entry at another time, what else it holds kept. */
    fun at(hour: Int = this.hour, minute: Int = this.minute, weekday: Int = this.weekday) =
        ScheduleEvent(raw + jsonObject("hour" to hour, "minute" to minute, "weekday" to weekday).entries)

    /** An entry that runs says nothing of `disabled`. */
    fun disabled(disabled: Boolean) = ScheduleEvent(if (disabled) raw + ("disabled" to JsonValue.Bool(true)) else raw - "disabled")

    companion object {
        val weekdayNames = listOf(
            "Every day", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday", "Weekdays", "Weekends",
        )

        /** The schedule as it is listed: an entry of its own, or a loop's entries together in their order. */
        fun rows(events: List<ScheduleEvent>): List<List<ScheduleEvent>> =
            events.withIndex().groupBy { (index, event) -> event.loop ?: index }.values
                .map { row -> row.map { it.value }.sortedBy { it.at } }

        fun new(sceneId: String, hour: Int, minute: Int, weekday: Int) = ScheduleEvent(
            jsonObject(
                "id" to UUID.randomUUID().toString(), "hour" to hour, "minute" to minute, "weekday" to weekday,
                "event" to "setCurrentScene", "payload" to mapOf("sceneId" to sceneId),
            ).entries,
        )
    }
}

data class FrameSchedule(val events: List<ScheduleEvent>, val disabled: Boolean)

/**
 * "Render scenes" as the settings offer it on one frame (the SPA's
 * RenderOnServerChoice, PowerSettingsFields.tsx). The words are the SPA's.
 */
data class RenderOnServerChoice(
    val serverName: String,
    /** What the scenes reach once they run there. */
    val reach: String,
    /** Why it cannot be chosen yet (firmware too old), or null. */
    val disabledReason: String? = null,
    /** What choosing it costs, said under it once it is chosen. */
    val note: String? = null,
) {
    val remoteLabel: String get() = "On $serverName"
    val explanation: String
        get() = "On the server, $serverName runs this frame's scenes and sends it the finished picture. The frame only " +
            "wakes, downloads the picture and refreshes the screen: no scene code, no image decoding and no data " +
            "fetching on the frame, so a battery lasts longer. When nothing changed, the frame skips the download and " +
            "the refresh. A sleeping frame's next picture is drawn just before it wakes. $reach The frame changes over " +
            "at its next render."
}

/**
 * "Processor speed" as the settings offer it (PowerSettingsFields.tsx
 * CpuModeField): an ESP32's chip clock, or a Pi/Linux frame's CPU governor
 * (frameos/src/frameos/cpu_governor.nim).
 */
data class CpuModeChoice(
    val disabledReason: String? = null,
    /** What the frame says it runs at now (cloud `hardware.cpuMhz`). */
    val reportedMhz: Int? = null,
    /** A Pi/Linux frame: the kernel's governor, set live, not the chip's clock. */
    val linux: Boolean = false,
    /** The governor a Linux frame reported running (cloud `hardware.cpuGovernor`). */
    val reportedGovernor: String? = null,
    /** When a Linux frame takes a change (live on the cloud, with the next deploy on a backend). */
    val appliedNote: String? = null,
) {
    data class Option(val value: String, val label: String)

    val choices: List<Option> get() = if (linux) linuxOptions else options
    val text: String
        get() = if (linux) "$LINUX_EXPLANATION ${appliedNote ?: "Applied without a restart."}" else EXPLANATION

    /** What the frame last said it runs at, in words; null when it said nothing. */
    val reported: String?
        get() {
            if (!linux) return reportedMhz?.let { "Running at $it MHz now." }
            val parts = listOfNotNull(reportedMhz?.let { "$it MHz" }, reportedGovernor?.let { "the $it governor" })
            return if (parts.isEmpty()) null else "Last reported: ${parts.joinToString(", ")}."
        }

    companion object {
        /** The ESP32's words; [choices] has the ones for this frame. */
        val options = listOf(
            Option("auto", "Automatic (default)"),
            Option("battery", "Battery: 160 MHz"),
            Option("performance", "Performance: 240 MHz"),
        )
        val linuxOptions = listOf(
            Option("auto", "Automatic (default): fast while busy"),
            Option("battery", "Battery: always the lowest speed"),
            Option("performance", "Performance: always the highest speed"),
        )
        const val EXPLANATION = "Battery runs the chip at 160 MHz, performance at 240 MHz, which renders about a third " +
            "faster. Automatic renders at 240 MHz. On Automatic and Battery the chip slows down while it waits, for the " +
            "screen to refresh or for the next tap. Performance keeps it at full speed all the time, which costs battery " +
            "life. Saving a change reboots the frame."
        const val LINUX_EXPLANATION = "How fast the processor runs. Automatic runs it at its highest speed while the frame " +
            "works (a render, a video, a scene switch) and at its lowest while it waits. Performance keeps it at its " +
            "highest speed: the quickest renders, for a little more power and heat. Battery keeps it at its lowest speed. " +
            "A Raspberry Pi frame on mains power is best on Automatic or Performance."
    }
}

/**
 * "Waveform" for a frame whose panel offers an experimental one
 * (docs/epaper-waveforms.md; the SPA's EpaperWaveformField). Stock is the
 * panel's own; a picked one says what it does, its warning and whose work it
 * is.
 */
data class EpaperWaveformChoice(
    val options: List<EpaperWaveform>,
    val disabledReason: String? = null,
    /** When the frame takes a change. */
    val appliedNote: String,
) {
    /** The words under the picker for the waveform [id]. */
    fun text(id: String): String {
        if (disabledReason != null) return disabledReason
        val wave = EpaperWaveforms.waveform(id)
        if (wave.isStock) return "$EXPLANATION ${wave.summary}"
        return listOf(wave.summary, wave.warning, wave.creditLine, appliedNote).joinToString(" ")
    }

    companion object {
        const val EXPLANATION = "How the panel moves its ink. Stock is what its maker wrote; the others are " +
            "experimental. Also set on the frame itself, on its settings page."
    }
}

/**
 * The settings the app edits for this frame, by wire name. On the cloud it is
 * what the contract lets this frame's profile and firmware take; on a backend
 * every one of them (the backend validates the rest).
 */
fun FrameOsService.editableSettings(frame: Frame): Set<String> {
    // No "interval": a frame renders on its scene's own refresh interval.
    val power = setOf("deep_sleep", "deep_sleep_on_battery", "wake_check_seconds")
    val common = setOf("rotate", "scaling_mode", "render_scale", "timezone", "frame_settings_on_screen", "debug", "flip")
    if (kind == PlaneKind.CLOUD) return (common + power) intersect CloudSettingsContract.shared.keys(frame)
    // A backend keeps an ESP32's power settings in device_config (edited in
    // the web workspace), and flip is a Linux setting.
    return if (frame.isEmbedded) common - "flip" else common
}

/**
 * Settings the app edits by their cloud name that a backend keeps in an
 * ESP32's device_config, under the camelCase name (`cpu_mode` and the
 * waveform a Pi's too: app/utils/cpu_mode.py, docs/epaper-waveforms.md).
 */
private val deviceConfigSettings = mapOf(
    "render_mode" to "renderMode", "cpu_mode" to "cpuMode", "epaper_waveform" to "epaperWaveform",
    "epaper_waveform_options" to "epaperWaveformOptions",
    // The frame's sound (docs/audio.md): a Pi's frame.json deviceConfig, an ESP32's settings poll.
    "volume" to "volume", "muted" to "muted", "sound_route" to "soundRoute",
    // The microphone's switch and gain (docs/audio.md "Inputs"), the same two ways.
    "microphone_off" to "microphoneOff", "input_gain" to "inputGain",
)

/**
 * Save settings and send them to the frame. Cloud: `POST …/settings` (queued
 * as `set_settings`). Backend: `POST /api/frames/{id}` then a deploy ("Deploy
 * settings").
 */
suspend fun FrameOsService.saveSettings(frame: Frame, changes: Map<String, JsonValue>): ActionOutcome {
    val body = settingsBody(frame, changes) ?: return ActionOutcome.done("Nothing changed.")
    if (kind == PlaneKind.CLOUD) {
        val answer = client.post(framePath(frame, "/settings"), jsonObject(body))
        return ActionOutcome.from(answer, "Saved. The frame takes the settings when it next checks in.")
    }
    client.post(framePath(frame), jsonObject(body))
    // Where the scenes run and the processor speed live in an ESP32's
    // device_config, which the board reads on its next settings poll (the
    // SPA's setEmbeddedPowerSettings): no deploy for those alone. A Pi takes
    // its processor speed (device_config.cpuMode) in frame.json, with a deploy.
    if (frame.isEmbedded && body.keys.all { it == "device_config" }) {
        return ActionOutcome.done("Saved. The frame takes it on its next settings poll.")
    }
    return deploy(frame)
}

/**
 * What a save posts for [changes], or null when nothing is left to save.
 * Cloud: `{settings}`. Backend: the frame's own columns, with its
 * device_config when a setting kept there changed.
 */
internal fun FrameOsService.settingsBody(frame: Frame, changes: Map<String, JsonValue>): Map<String, JsonValue>? {
    var settings = changes
    // The contract wants a zone (minLen 1): no zone is not a setting.
    if (kind == PlaneKind.CLOUD && settings["timezone"] == JsonValue.Str("")) settings = settings - "timezone"
    val text = settings["epaper_waveform_options"]
    if (text != null) {
        // The frame alone reads the options: here they are text, trimmed and
        // held to their length. They are the picked waveform's, so a save
        // that leaves the panel's own keeps what is stored.
        val picked = settings["epaper_waveform"].strictString ?: epaperWaveform(frame)
        settings = if (EpaperWaveforms.waveform(picked).isStock) {
            settings - "epaper_waveform_options"
        } else {
            settings + ("epaper_waveform_options" to JsonValue.Str(EpaperWaveforms.optionsText(text.strictString)))
        }
    }
    if (settings.isEmpty()) return null
    if (kind == PlaneKind.CLOUD) return mapOf("settings" to JsonValue.Obj(settings))
    val (device, columns) = settings.entries.partition { it.key in deviceConfigSettings }
    val body = columns.associate { it.toPair() }.toMutableMap()
    if (device.isNotEmpty()) {
        // The snake_case twin is what a USB provisioning writes; the device
        // would keep reading a stale copy it checks first.
        body["device_config"] = JsonValue.Obj(
            frame.deviceConfig - device.map { it.key }.toSet() + device.map { deviceConfigSettings.getValue(it.key) to it.value },
        )
    }
    return body
}

// region where the scenes run, and the processor speed (Settings, Power)

/**
 * "Render scenes" for this frame (the SPA's RenderScenesField, offered where
 * frameSettingsContext.tsx offers it), or null where it is not: on the cloud
 * an ESP32 that can render itself (a C3 is rendered by the cloud anyway),
 * gated on the firmware that takes `render_mode`; on a backend an embedded
 * ESP32 that is not a thin client.
 */
fun FrameOsService.renderOnServerChoice(frame: Frame): RenderOnServerChoice? {
    if (kind == PlaneKind.BACKEND) {
        if (frame.mode != "embedded" || !RenderOnServer.backendOffers(embeddedPlatform(frame))) return null
        return RenderOnServerChoice(
            serverName = "the backend",
            reach = "Scenes then fetch their data from the backend, so they reach what it reaches: your network, a VPN.",
        )
    }
    if (CloudSettingsContract.profile(frame) != "esp32" || !RenderOnServer.canRenderItself(frame["hardware"])) return null
    return RenderOnServerChoice(
        serverName = "FrameOS Cloud",
        reach = "Scenes then fetch their data from FrameOS Cloud, which reaches public addresses only, not your network.",
        disabledReason = needsNewer(frame, "render_mode", "Rendering on the server"),
        note = "Counts as one of your plan's cloud-rendered frames (Settings, Usage), and the cloud draws it no more " +
            "often than your plan's minimum interval.",
    )
}

/** "… needs FrameOS 2026.11.7 or newer on the frame.", or null when the frame's firmware takes [key]. */
private fun needsNewer(frame: Frame, key: String, what: String): String? {
    val contract = CloudSettingsContract.shared
    if (key in contract.keys(frame)) return null
    return "$what needs FrameOS ${contract.since(key, CloudSettingsContract.profile(frame)).orEmpty()} or newer on the frame."
}

/**
 * Where the frame's scenes run now: the owner's setting, else (cloud) what the
 * device reports running with.
 */
fun FrameOsService.renderMode(frame: Frame): RenderMode = when (kind) {
    PlaneKind.CLOUD -> RenderOnServer.cloudMode(frame["render_mode"], frame["hardware"])
    PlaneKind.BACKEND -> RenderOnServer.backendMode(frame["device_config"], frame["embedded"])
}

/**
 * "Processor speed" for this frame (the SPA's CpuModeField), or null: every
 * cloud frame but a virtual one, gated on the firmware that takes `cpu_mode`
 * on its profile (an ESP32's clock, a Pi's governor later); on a backend an
 * embedded board with the ESP32 power profile, and every Pi/Linux frame.
 */
fun FrameOsService.cpuModeChoice(frame: Frame): CpuModeChoice? {
    if (kind == PlaneKind.BACKEND) {
        if (frame.mode != "embedded") {
            return CpuModeChoice(linux = true, appliedNote = "The frame takes it with the next deploy, without a restart.")
        }
        return if (RenderOnServer.backendPowerProfile(embeddedPlatform(frame)) == "esp32") CpuModeChoice() else null
    }
    val linux = CloudSettingsContract.profile(frame) != "esp32"
    if (linux && frame.hardware["platform"].string == "virtual") return null
    // A Pico's clock is its firmware's: its profile has no such key.
    if (!CloudSettingsContract.shared.takes("cpu_mode", frame)) return null
    return CpuModeChoice(
        disabledReason = needsNewer(frame, "cpu_mode", "The processor speed"),
        reportedMhz = frame.hardware["cpuMhz"].int,
        linux = linux,
        reportedGovernor = if (linux) frame.hardware["cpuGovernor"].string else null,
        appliedNote = if (linux) "Applied without a restart." else null,
    )
}

/** The processor speed the frame is set to (cloud: else what it reports), `auto` by default. */
fun FrameOsService.cpuMode(frame: Frame): String {
    val value = when (kind) {
        PlaneKind.CLOUD -> frame["cpu_mode"].nonNull ?: frame.hardware["cpuMode"]
        PlaneKind.BACKEND -> frame.deviceConfig["cpuMode"].nonNull ?: frame.deviceConfig["cpu_mode"]
    }
    return value.strictString?.takeIf { mode -> CpuModeChoice.options.any { it.value == mode } } ?: "auto"
}

// region the frame's sound (Settings, Sound; docs/audio.md)

/**
 * "Sound" for this frame (the SPA's SoundSection), or null where it makes
 * none (FrameSound.present). Cloud: gated on the firmware that takes
 * `volume`; where each kind of sound goes on a Linux frame alone.
 */
fun FrameOsService.soundChoice(frame: Frame): SoundChoice? {
    if (!FrameSound.present(frame, kind)) return null
    if (kind == PlaneKind.BACKEND) {
        val linux = frame.mode != "embedded"
        return SoundChoice(
            linux = linux, outputs = FrameSound.outputs(frame),
            appliedNote = if (linux) {
                "The frame takes it with the next deploy, without a restart."
            } else {
                "The frame takes it at its next settings check, without a restart."
            },
        )
    }
    return SoundChoice(
        disabledReason = needsNewer(frame, "volume", "The volume"),
        linux = CloudSettingsContract.profile(frame) != "esp32",
        outputs = FrameSound.outputs(frame),
        appliedNote = "Applies without a restart.",
    )
}

/** The frame's volume, 0..100 (cloud: else what it reports), 100 by default. */
fun FrameOsService.volume(frame: Frame): Int = FrameSound.volume(
    if (kind == PlaneKind.CLOUD) frame["volume"].nonNull ?: frame.hardware["volume"] else frame.deviceConfig["volume"],
)

/** Whether the frame is muted (cloud: else what it reports). */
fun FrameOsService.muted(frame: Frame): Boolean =
    (if (kind == PlaneKind.CLOUD) frame["muted"].nonNull ?: frame.hardware["muted"] else frame.deviceConfig["muted"]) ==
        JsonValue.Bool(true)

/** Where each kind of sound goes, an output id each ("" automatic): media to signals. */
fun FrameOsService.soundRoute(frame: Frame): Pair<String, String> = FrameSound.route(soundRouteValue(frame))

/** The input a recording and the voice chat hear, an input id each ("" automatic): record to voice. */
fun FrameOsService.inputRoute(frame: Frame): Pair<String, String> = FrameSound.inputRoute(soundRouteValue(frame))

private fun FrameOsService.soundRouteValue(frame: Frame): JsonValue? = if (kind == PlaneKind.CLOUD) {
    frame["sound_route"].nonNull ?: frame.hardware["soundRoute"]
} else {
    frame.deviceConfig["soundRoute"].nonNull ?: frame.deviceConfig["sound_route"]
}

// region the microphone (Settings, Sound; docs/audio.md "Inputs")

/**
 * The microphone for this frame (the SPA's MicrophoneFields), or null where
 * it hears nothing (FrameSound.hears). Cloud: gated on the firmware that
 * takes `microphone_off`; which input hears on a Linux frame alone.
 */
fun FrameOsService.microphoneChoice(frame: Frame): MicrophoneChoice? {
    if (!FrameSound.hears(frame, kind)) return null
    if (kind == PlaneKind.BACKEND) {
        val linux = frame.mode != "embedded"
        return MicrophoneChoice(
            linux = linux, inputs = FrameSound.inputs(frame),
            appliedNote = if (linux) {
                "The frame takes it with the next deploy, without a restart."
            } else {
                "The frame takes it at its next settings check, without a restart."
            },
        )
    }
    val contract = CloudSettingsContract.shared
    val profile = CloudSettingsContract.profile(frame)
    return MicrophoneChoice(
        disabledReason = if ("microphone_off" in contract.keys(frame)) {
            null
        } else {
            "The microphone's settings need FrameOS ${contract.since("microphone_off", profile).orEmpty()} or newer on the frame."
        },
        linux = profile != "esp32",
        inputs = FrameSound.inputs(frame),
        appliedNote = "Applies without a restart.",
    )
}

/** Whether every microphone is off (cloud: else what the frame reports). */
fun FrameOsService.microphoneOff(frame: Frame): Boolean = (
    if (kind == PlaneKind.CLOUD) {
        frame["microphone_off"].nonNull ?: frame.hardware["microphoneOff"]
    } else {
        frame.deviceConfig["microphoneOff"].nonNull ?: frame.deviceConfig["microphone_off"]
    }
    ) == JsonValue.Bool(true)

/** The microphone's gain in dB, -12..24 (cloud: else what the frame reports), 0 by default. */
fun FrameOsService.inputGain(frame: Frame): Int = FrameSound.gain(
    if (kind == PlaneKind.CLOUD) {
        frame["input_gain"].nonNull ?: frame.hardware["inputGain"]
    } else {
        frame.deviceConfig["inputGain"].nonNull ?: frame.deviceConfig["input_gain"]
    },
)

// endregion

/**
 * "Waveform" for this frame (the SPA's EpaperWaveformField), or null: only a
 * panel the table lists (a Pi's `device`, an ESP32's reported `panel`) offers
 * more than its own. Cloud: gated on the firmware that takes
 * `epaper_waveform`.
 */
fun FrameOsService.epaperWaveformChoice(frame: Frame): EpaperWaveformChoice? {
    val hardwareDevice = if (kind == PlaneKind.CLOUD) frame.hardware["device"].strictString else null
    val options = EpaperWaveforms.offeredBy(listOf(frame.device, frame.hardware["panel"].strictString, hardwareDevice))
    if (options.size <= 1 || frame.hardware["platform"].string == "virtual") return null
    if (kind == PlaneKind.BACKEND) {
        return EpaperWaveformChoice(
            options = options,
            appliedNote = if (frame.isEmbedded) {
                "The frame takes it at its next settings check (FrameOS 2026.12.6 or newer) and restarts."
            } else {
                "The frame takes it with the next deploy (FrameOS 2026.12.6 or newer)."
            },
        )
    }
    val contract = CloudSettingsContract.shared
    // A Pico drives its panel with the maker's waveform alone.
    if (!contract.takes("epaper_waveform", frame)) return null
    val since = contract.since("epaper_waveform", CloudSettingsContract.profile(frame)).orEmpty()
    return EpaperWaveformChoice(
        options = options,
        disabledReason = if ("epaper_waveform" in contract.keys(frame)) {
            null
        } else {
            "Experimental waveforms need FrameOS $since or newer on the frame."
        },
        appliedNote = "Saving restarts the frame.",
    )
}

/**
 * The waveform the frame is set to: on the cloud else what it reports, on a
 * backend (told of a choice alone) else its panel's default.
 */
fun FrameOsService.epaperWaveform(frame: Frame): String {
    val value = when (kind) {
        PlaneKind.CLOUD -> frame["epaper_waveform"].nonNull ?: frame.hardware["epaperWaveform"]
        PlaneKind.BACKEND -> frame.deviceConfig["epaperWaveform"].nonNull ?: frame.deviceConfig["epaper_waveform"].nonNull
            ?: return EpaperWaveforms.defaultFor(listOf(frame.device, frame.hardware["panel"].strictString)).id
    }
    return EpaperWaveforms.waveform(value.strictString).id
}

/**
 * The waveform's options the frame is set to (cloud: else what it reports),
 * as text: "" for the waveform's own values.
 */
fun FrameOsService.epaperWaveformOptions(frame: Frame): String {
    val value = when (kind) {
        PlaneKind.CLOUD -> frame["epaper_waveform_options"].nonNull ?: frame.hardware["epaperWaveformOptions"]
        PlaneKind.BACKEND -> frame.deviceConfig["epaperWaveformOptions"].nonNull ?: frame.deviceConfig["epaper_waveform_options"]
    }
    return EpaperWaveforms.optionsText(value.strictString)
}

private fun embeddedPlatform(frame: Frame): String? = frame["embedded"]["platform"].strictString

// region what a frame's page offers

/**
 * Whether the frame keeps a schedule a plane can set: every frame but a cloud
 * one whose device serves no `set_schedule` (a Pico).
 */
fun FrameOsService.offersSchedule(frame: Frame): Boolean =
    kind != PlaneKind.CLOUD || CloudSettingsContract.shared.serves("set_schedule", frame)

/**
 * Whether the frame has files a plane can list: every frame but a cloud one
 * whose device serves no `assets_list` (a Pico has no storage).
 */
fun FrameOsService.offersFiles(frame: Frame): Boolean =
    kind != PlaneKind.CLOUD || CloudSettingsContract.shared.serves("assets_list", frame)

/**
 * Whether the screen can be turned on and off from here: a Linux frame
 * (`set_display_power`; the `turnOn` / `turnOff` events on a backend).
 */
fun FrameOsService.offersDisplayPower(frame: Frame): Boolean =
    !frame.isEmbedded && (kind != PlaneKind.CLOUD || CloudSettingsContract.shared.serves("set_display_power", frame))

/**
 * Whether the frame can be asked for a metrics sample now (`get_metrics`). A
 * Pico sends one each time it checks in and answers no such ask.
 */
fun FrameOsService.offersFreshMetrics(frame: Frame): Boolean =
    kind != PlaneKind.CLOUD || CloudSettingsContract.shared.serves("get_metrics", frame)

/**
 * What the Metrics page says where there is nothing to ask for (the SPA's
 * words under its disabled Request button); null where there is.
 */
fun FrameOsService.freshMetricsNote(frame: Frame): String? = when {
    offersFreshMetrics(frame) -> null
    frame.isPico -> "A Pico sends a metrics sample by itself each time it checks in. There is nothing to request."
    else -> "This frame sends its metrics by itself. There is nothing to request."
}

/**
 * Whether Local network access is this frame's to switch: a cloud frame that
 * runs its own scenes (docs/lan-access.md). The cloud draws a Pico's, and
 * reaches public addresses only.
 */
fun FrameOsService.offersLanAccess(frame: Frame): Boolean =
    kind == PlaneKind.CLOUD && CloudSettingsContract.shared.serves("lan_access_set", frame)

/**
 * Why this frame's page is shorter than another's, in words; null when it is
 * not. A Pico on FrameOS Cloud: the cloud draws its scenes, and it serves a
 * handful of verbs (the contract's `pico` profile). The words are the SPA's
 * reasons (workspaceSurfaces.ts picoCapabilityDisabledReasons).
 */
fun FrameOsService.thinClientNote(frame: Frame): String? {
    if (kind != PlaneKind.CLOUD || CloudSettingsContract.profile(frame) != "pico") return null
    return "FrameOS Cloud draws this frame's scenes. A Pico has no schedule yet and keeps no files. " +
        "It cannot update itself: copy its new firmware onto the board from the web workspace."
}

// endregion

// endregion
// region the schedule and the button map

fun FrameOsService.schedule(frame: Frame): FrameSchedule = FrameSchedule(
    frame["schedule"]["events"].items.mapNotNull { it.obj }.map(::ScheduleEvent), frame["schedule"]["disabled"].bool == true,
)

suspend fun FrameOsService.saveSchedule(frame: Frame, schedule: FrameSchedule): ActionOutcome {
    val value = buildMap {
        put("events", JsonValue.of(schedule.events.map { it.raw }))
        if (schedule.disabled) put("disabled", JsonValue.Bool(true))
    }
    if (kind == PlaneKind.BACKEND) {
        client.post(framePath(frame), jsonObject("schedule" to value))
        return deploy(frame)
    }
    val zone = try {
        ZoneId.of(frame["timezone"].string.orEmpty())
    } catch (_: DateTimeException) {
        ZoneId.systemDefault()
    }
    val answer = client.post(
        framePath(frame, "/schedule"),
        jsonObject("schedule" to value, "utcOffsetMinutes" to zone.rules.getOffset(Instant.now()).totalSeconds / 60),
    )
    return ActionOutcome.from(answer, "Saved. The frame takes the schedule when it next checks in.")
}

/**
 * The frame's own button map, or null when it runs its board's preset (read
 * with [ButtonBindings.split]).
 */
fun FrameOsService.eventMap(frame: Frame): List<JsonValue>? = frame["event_map"].array

/**
 * How many rules the frame's button map holds: an ESP32 keeps it in a 1 KB
 * slot (the contract's esp32 rule; eight on firmware before the triple press,
 * which the cloud keeps to), the rest 32.
 */
fun FrameOsService.eventMapLimit(frame: Frame): Int {
    val profile = CloudSettingsContract.profile(frame)
    val limit = CloudSettingsContract.shared.maxItems("event_map", profile) ?: 32
    val older = profile == "esp32" && !ButtonBindings.supportsTriplePress(frame, cloud = kind == PlaneKind.CLOUD)
    return if (older) minOf(limit, 8) else limit
}

/**
 * Replace the frame's button map. An empty list is a choice and stays empty
 * (no buttons do anything frame-wide).
 */
suspend fun FrameOsService.saveEventMap(frame: Frame, rules: List<JsonValue>): ActionOutcome =
    saveSettings(frame, mapOf("event_map" to JsonValue.Arr(rules)))

// endregion
