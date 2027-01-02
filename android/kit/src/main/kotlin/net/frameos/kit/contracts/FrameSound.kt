package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.strictString
import net.frameos.kit.models.Frame
import net.frameos.kit.services.Microphone

/** One output a frame can sound through (`hardware.soundOutputs`, docs/audio.md "Outputs"). */
data class SoundOutput(
    /** Stable: `buzzer`, `speaker`, a Pi's `alsa:<card id>`, later `bt:<address>`. */
    val id: String,
    val kind: String,
    val name: String,
    /** Whether it can be heard now. */
    val present: Boolean = true,
    /** Where media / signals go now. */
    val media: Boolean = false,
    val feedback: Boolean = false,
)

/** One input a frame can hear through (`hardware.soundInputs`, docs/audio.md "Inputs"). */
data class SoundInput(
    /** Stable: an ESP32's `pdm` or `codec`, a Pi's `alsa:<card id>`. */
    val id: String,
    val kind: String,
    val name: String,
    /** Whether it can hear now. */
    val present: Boolean = true,
    /** What a recording / the voice chat hears now. */
    val record: Boolean = false,
    val voice: Boolean = false,
)

/**
 * A frame's sound in its settings (docs/audio.md): one volume and one mute,
 * and on a Linux frame where each kind of sound goes; the microphone's switch
 * and gain, and on a Linux frame which input hears. A port of
 * frontend/src/utils/frameSound.ts and of `frameHasSounds`
 * (utils/clickSounds.ts), which decide where the SPA shows its Sound section;
 * the iOS kit's FrameSound is its twin.
 */
object FrameSound {
    /**
     * The board presets that make sounds: a buzzer, or the codec's speaker
     * (the SPA's SOUND_HARDWARE_PRESETS, the backend's EMBEDDED_SOUND_PRESETS).
     */
    val hardwarePresets = setOf(
        "seeed_reterminal_sticky", "seeed_reterminal_e1001", "seeed_reterminal_e1002", "seeed_reterminal_e1003",
        "seeed_reterminal_e1004", "waveshare_esp32_s3_photopainter", "waveshare_esp32_s3_epaper_13_3e6",
        "waveshare_esp32_s3_touch_amoled_2_06", "elecrow_crowpanel_watch_2in01", "elecrow_crowpanel_advance_2in8", "espressif_esp_mosaico",
    )

    /** The outputs a Raspberry Pi has before it said anything (the SPA's PI_SOUND_OUTPUTS). */
    val piOutputs = listOf(
        SoundOutput("alsa:vc4hdmi0", "hdmi", "HDMI 1"),
        SoundOutput("alsa:vc4hdmi1", "hdmi", "HDMI 2"),
        SoundOutput("alsa:Headphones", "headphones", "Headphone jack"),
    )

    /**
     * Whether the frame makes sounds, so its settings offer the volume: any
     * Linux frame but a virtual one, and an ESP32 board that reports sounds
     * (else its preset, or a buzzer pin someone set). Never a board whose
     * profile takes no volume (a Pico has no speaker and no buzzer).
     */
    fun present(frame: Frame, plane: PlaneKind): Boolean {
        if (frame.hardware["platform"].strictString == "virtual") return false
        if (plane == PlaneKind.CLOUD) {
            if (!CloudSettingsContract.shared.takes("volume", frame)) return false
            if (CloudSettingsContract.profile(frame) != "esp32") return true
            (frame.hardware["sounds"] as? JsonValue.Bool)?.let { return it.value }
            if (frame.hardware["hardwarePreset"].strictString in hardwarePresets) return true
            return (frame["buzzer_pin"].nonNull.int ?: frame.hardware["buzzerPin"].int ?: -1) >= 0
        }
        if (frame.mode != "embedded") return true
        val config = frame.deviceConfig
        val preset = frame["embedded"]["hardwarePreset"].strictString ?: config["hardwarePreset"].strictString
        if (preset in hardwarePresets) return true
        return ((config["buzzerPin"].nonNull ?: config["buzzer_pin"].nonNull).int ?: -1) >= 0
    }

    /** The volume, held to 0..100, 100 when unset. */
    fun volume(value: JsonValue?): Int {
        val number = value.double?.takeIf { it.isFinite() } ?: return 100
        return Math.round(number).toInt().coerceIn(0, 100)
    }

    /** The outputs the frame said it has, each once: the cloud's `hardware.soundOutputs`, else a backend's `sound.outputs`. */
    fun outputs(frame: Frame): List<SoundOutput> {
        val raw = (frame.hardware["soundOutputs"] as? JsonValue.Arr)?.values ?: frame["sound"]["outputs"].items
        val seen = mutableSetOf<String>()
        return raw.mapNotNull { item ->
            val id = item["id"].strictString?.takeIf { it.isNotEmpty() && it.length <= 64 && seen.add(it) }
                ?: return@mapNotNull null
            val name = item["name"].strictString?.trim().orEmpty()
            SoundOutput(
                id = id, kind = item["kind"].strictString.orEmpty(), name = name.ifEmpty { id },
                present = item["present"] != JsonValue.Bool(false), media = item["media"] == JsonValue.Bool(true),
                feedback = item["feedback"] == JsonValue.Bool(true),
            )
        }
    }

    data class Choice(val value: String, val label: String)

    /**
     * A "plays on" picker's choices: Automatic, the outputs (a Pi's usual
     * three when it reported none), "(not connected)" beside one that is
     * not there now, and a chosen id on no list.
     */
    fun choices(outputs: List<SoundOutput>, chosen: String, kind: String): List<Choice> {
        val list = outputs.ifEmpty { piOutputs }
        val now = if (chosen.isEmpty()) outputs.firstOrNull { if (kind == "media") it.media else it.feedback } else null
        val choices = listOf(Choice("", now?.let { "Automatic (now ${it.name})" } ?: "Automatic")) +
            list.map { Choice(it.id, if (it.present) it.name else "${it.name} (not connected)") }
        return if (chosen.isNotEmpty() && choices.none { it.value == chosen }) choices + Choice(chosen, "$chosen (not seen)") else choices
    }

    /** `sound_route` as two ids, "" automatic. */
    fun route(value: JsonValue?): Pair<String, String> = routeId(value["media"]) to routeId(value["feedback"])

    private fun routeId(text: JsonValue?) = text.strictString?.takeIf { it.length <= 64 }.orEmpty()

    // region the inputs (docs/audio.md "Inputs")

    /** The microphone's gain in dB (the contract's `input_gain`). */
    val gainRange = -12..24

    /**
     * Whether the frame hears, so its settings offer the microphone: a Linux
     * frame that reported an input, an ESP32 board with a microphone (the
     * SPA's `soundInput`).
     */
    fun hears(frame: Frame, plane: PlaneKind): Boolean {
        if (frame.hardware["platform"].strictString == "virtual") return false
        if (plane == PlaneKind.CLOUD) {
            if (!CloudSettingsContract.shared.takes("microphone_off", frame)) return false
            if (CloudSettingsContract.profile(frame) != "esp32") return inputs(frame).isNotEmpty()
            return Microphone.present(frame, plane) || frame.hardware["microphone"] == JsonValue.Bool(true)
        }
        if (frame.mode != "embedded") return inputs(frame).isNotEmpty()
        return Microphone.present(frame, plane)
    }

    /** The gain, held to -12..24 dB, 0 when unset. */
    fun gain(value: JsonValue?): Int {
        val number = value.double?.takeIf { it.isFinite() } ?: return 0
        return Math.round(number).toInt().coerceIn(gainRange.first, gainRange.last)
    }

    /** "+6 dB", "0 dB", "-3 dB". */
    fun gainLabel(gain: Int): String = "${if (gain > 0) "+" else ""}$gain dB"

    /** The inputs the frame said it has, each once: the cloud's `hardware.soundInputs`, else a backend's `sound.inputs`. */
    fun inputs(frame: Frame): List<SoundInput> {
        val raw = (frame.hardware["soundInputs"] as? JsonValue.Arr)?.values ?: frame["sound"]["inputs"].items
        val seen = mutableSetOf<String>()
        return raw.mapNotNull { item ->
            val id = item["id"].strictString?.takeIf { it.isNotEmpty() && it.length <= 64 && seen.add(it) }
                ?: return@mapNotNull null
            val name = item["name"].strictString?.trim().orEmpty()
            SoundInput(
                id = id, kind = item["kind"].strictString.orEmpty(), name = name.ifEmpty { id },
                present = item["present"] != JsonValue.Bool(false), record = item["record"] == JsonValue.Bool(true),
                voice = item["voice"] == JsonValue.Bool(true),
            )
        }
    }

    /**
     * A "hears" picker's choices: Automatic (saying what it hears now), the
     * inputs, "(not connected)" beside one not there now, a chosen id on no list.
     */
    fun inputChoices(inputs: List<SoundInput>, chosen: String, use: String): List<Choice> {
        val now = if (chosen.isEmpty()) inputs.firstOrNull { if (use == "record") it.record else it.voice } else null
        val choices = listOf(Choice("", now?.let { "Automatic (now ${it.name})" } ?: "Automatic")) +
            inputs.map { Choice(it.id, if (it.present) it.name else "${it.name} (not connected)") }
        return if (chosen.isNotEmpty() && choices.none { it.value == chosen }) choices + Choice(chosen, "$chosen (not seen)") else choices
    }

    /** The inputs half of `sound_route`, two ids, "" automatic: record to voice. */
    fun inputRoute(value: JsonValue?): Pair<String, String> = routeId(value["record"]) to routeId(value["voice"])

    /** The whole `sound_route` a save sends (the SPA's wholeSoundRoute): both outputs always, an input only when chosen. */
    fun wholeRoute(media: String, feedback: String, record: String, voice: String): JsonValue = JsonValue.of(
        buildMap {
            put("media", media)
            put("feedback", feedback)
            if (record.isNotEmpty()) put("record", record)
            if (voice.isNotEmpty()) put("voice", voice)
        },
    )

    // endregion
}

/** "Sound" as the settings offer it (the SPA's SoundSection). */
data class SoundChoice(
    val disabledReason: String? = null,
    /** A Linux frame: where each kind of sound goes is chosen too. */
    val linux: Boolean,
    val outputs: List<SoundOutput>,
    /** When the frame takes a change. */
    val appliedNote: String,
) {
    val text: String get() = disabledReason ?: "$VOLUME_HELP $appliedNote"

    companion object {
        const val VOLUME_HELP = "How loud the frame is: its tones, its tap and click sounds, a video's sound and " +
            "anything a scene plays. A scene can make its own sound quieter, never louder."
    }
}

/** The microphone as the settings offer it (the SPA's MicrophoneFields). */
data class MicrophoneChoice(
    val disabledReason: String? = null,
    /** A Linux frame: which input a recording and the voice chat hear is chosen too. */
    val linux: Boolean,
    val inputs: List<SoundInput>,
    /** When the frame takes a change. */
    val appliedNote: String,
) {
    val text: String get() = disabledReason ?: "$OFF_HELP $appliedNote"

    companion object {
        const val OFF_HELP = "Nothing on the frame hears anything: no voice chat and no recording."
        const val GAIN_HELP = "Makes what the microphone hears louder or quieter, for a recording and the voice " +
            "chat alike. 0 dB keeps it as the board hears it."
    }
}
