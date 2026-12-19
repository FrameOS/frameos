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

/**
 * A frame's sound in its settings (docs/audio.md): one volume and one mute,
 * and on a Linux frame where each kind of sound goes. A port of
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
        "elecrow_crowpanel_watch_2in01", "elecrow_crowpanel_advance_2in8", "espressif_esp_mosaico",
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
     * (else its preset, or a buzzer pin someone set).
     */
    fun present(frame: Frame, plane: PlaneKind): Boolean {
        if (frame.hardware["platform"].strictString == "virtual") return false
        if (plane == PlaneKind.CLOUD) {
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
    fun route(value: JsonValue?): Pair<String, String> {
        fun id(text: JsonValue?) = text.strictString?.takeIf { it.length <= 64 }.orEmpty()
        return id(value["media"]) to id(value["feedback"])
    }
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
