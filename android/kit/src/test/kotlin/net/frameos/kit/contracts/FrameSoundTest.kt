package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.frameOf
import net.frameos.kit.serviceOf
import net.frameos.kit.services.inputGain
import net.frameos.kit.services.inputRoute
import net.frameos.kit.services.microphoneChoice
import net.frameos.kit.services.microphoneOff
import net.frameos.kit.services.muted
import net.frameos.kit.services.settingsBody
import net.frameos.kit.services.soundChoice
import net.frameos.kit.services.soundRoute
import net.frameos.kit.services.volume

/**
 * The frame's sound in the settings and the volume's button actions
 * (docs/audio.md), the ports of frontend/src/utils/frameSound.ts and
 * frameEventMap.ts; the iOS kit's FrameSoundTests are the same cases.
 */
class FrameSoundTest {
    @Test
    fun `offered where the frame makes sounds`() {
        val cloud = serviceOf(PlaneKind.CLOUD)
        val pi = frameOf(
            "id" to "a", "frameos_version" to "2026.12.7",
            "hardware" to mapOf(
                "platform" to "raspberry-pi-64", "volume" to 60,
                "soundOutputs" to listOf(
                    mapOf("id" to "alsa:vc4hdmi0", "kind" to "hdmi", "name" to "HDMI 1", "present" to true, "media" to true),
                    mapOf("id" to "alsa:vc4hdmi1", "kind" to "hdmi", "name" to "HDMI 2", "present" to false),
                ),
            ),
        )
        val choice = assertNotNull(cloud.soundChoice(pi))
        assertNull(choice.disabledReason)
        assertTrue(choice.linux)
        assertEquals(60, cloud.volume(pi))
        assertFalse(cloud.muted(pi))
        assertEquals(
            listOf("Automatic (now HDMI 1)", "HDMI 1", "HDMI 2 (not connected)"),
            FrameSound.choices(choice.outputs, "", "media").map { it.label },
        )
        // An older Pi: drawn, disabled.
        val old = frameOf("id" to "b", "frameos_version" to "2026.12.6", "hardware" to mapOf("platform" to "raspberry-pi-64"))
        assertNotNull(cloud.soundChoice(old)?.disabledReason)
        // An ESP32 by what it reports; a virtual frame never.
        val quiet = frameOf("id" to "c", "frameos_version" to "2026.12.7", "hardware" to mapOf("platform" to "esp32-s3", "sounds" to false))
        assertNull(cloud.soundChoice(quiet))
        val sticky = frameOf(
            "id" to "d", "frameos_version" to "2026.12.7",
            "hardware" to mapOf("platform" to "esp32-s3", "hardwarePreset" to "seeed_reterminal_sticky"),
        )
        assertEquals(false, cloud.soundChoice(sticky)?.linux)
        assertNull(cloud.soundChoice(frameOf("id" to "e", "hardware" to mapOf("platform" to "virtual"))))
        // A Pi that said nothing gets its usual three.
        assertEquals(
            listOf("", "alsa:vc4hdmi0", "alsa:vc4hdmi1", "alsa:Headphones"),
            FrameSound.choices(emptyList(), "", "media").map { it.value },
        )
        assertEquals("bt:1 (not seen)", FrameSound.choices(emptyList(), "bt:1", "media").last().label)
    }

    /** The boards that make sounds are the SPA's (utils/clickSounds.ts SOUND_HARDWARE_PRESETS). */
    @Test
    fun `presets match the SPA`() {
        val source = RepoFixtures.text("frontend/src/utils/clickSounds.ts")
        val list = source.substringAfter("SOUND_HARDWARE_PRESETS: ReadonlySet<string> = new Set([").substringBefore("])")
        val presets = list.lines().map { it.trim() }.filter { it.startsWith("'") }.map { it.substringAfter("'").substringBefore("'") }.toSet()
        assertTrue(presets.isNotEmpty())
        assertEquals(presets, FrameSound.hardwarePresets)
    }

    @Test
    fun `a backend keeps it in device_config`() {
        val backend = serviceOf(PlaneKind.BACKEND)
        val pi = frameOf(
            "id" to 5, "mode" to "rpios", "device_config" to mapOf("volume" to 30, "muted" to true),
            "sound" to mapOf("outputs" to listOf(mapOf("id" to "alsa:Headphones", "kind" to "headphones", "name" to "Headphone jack"))),
        )
        val choice = assertNotNull(backend.soundChoice(pi))
        assertTrue(choice.linux)
        assertEquals(listOf("alsa:Headphones"), choice.outputs.map { it.id })
        assertEquals(30, backend.volume(pi))
        assertTrue(backend.muted(pi))
        val body = assertNotNull(
            backend.settingsBody(
                pi,
                mapOf(
                    "volume" to JsonValue.of(40),
                    "sound_route" to JsonValue.of(mapOf("media" to "alsa:Headphones", "feedback" to "")),
                ),
            ),
        )
        val json = JsonValue.of(body)
        assertNull(json["volume"])
        assertNull(json["sound_route"])
        assertEquals(JsonValue.of(40), json["device_config"]["volume"])
        assertEquals(JsonValue.of(true), json["device_config"]["muted"])
        assertEquals(JsonValue.of("alsa:Headphones"), json["device_config"]["soundRoute"]["media"])
        // An ESP32 on a backend: by its preset or its buzzer.
        assertEquals(false, backend.soundChoice(frameOf("id" to 6, "mode" to "embedded", "device_config" to mapOf("buzzerPin" to 45)))?.linux)
        assertNull(backend.soundChoice(frameOf("id" to 7, "mode" to "embedded")))
        assertEquals(100, FrameSound.volume(JsonValue.of(140)))
        assertEquals(100, FrameSound.volume(null))
        assertEquals(0, FrameSound.volume(JsonValue.of(-2)))
    }

    /** The microphone (docs/audio.md "Inputs"): the SPA's MicrophoneFields, the iOS kit's same cases. */
    @Test
    fun `the microphone where the frame hears`() {
        val cloud = serviceOf(PlaneKind.CLOUD)
        val pi = frameOf(
            "id" to "a", "frameos_version" to "2026.12.7",
            "hardware" to mapOf(
                "platform" to "raspberry-pi-64", "inputGain" to 3, "soundRoute" to mapOf("media" to "alsa:vc4hdmi0"),
                "soundInputs" to listOf(
                    mapOf("id" to "alsa:Mic", "kind" to "usb", "name" to "USB microphone", "present" to true, "record" to true),
                    mapOf("id" to "alsa:hat", "kind" to "i2s", "name" to "Mic HAT", "present" to false),
                ),
            ),
        )
        val choice = assertNotNull(cloud.microphoneChoice(pi))
        assertNull(choice.disabledReason)
        assertTrue(choice.linux)
        assertEquals(listOf("alsa:Mic", "alsa:hat"), choice.inputs.map { it.id })
        assertEquals(3, cloud.inputGain(pi))
        assertFalse(cloud.microphoneOff(pi))
        assertEquals("" to "", cloud.inputRoute(pi))
        assertEquals("alsa:vc4hdmi0", cloud.soundRoute(pi).first)
        assertEquals(
            listOf("Automatic (now USB microphone)", "USB microphone", "Mic HAT (not connected)"),
            FrameSound.inputChoices(choice.inputs, "", "record").map { it.label },
        )
        assertEquals("Automatic", FrameSound.inputChoices(choice.inputs, "", "voice").first().label)
        assertEquals(listOf("", "alsa:gone"), FrameSound.inputChoices(emptyList(), "alsa:gone", "record").map { it.value })
        // A Pi that said it hears nothing has no microphone to set; an older one is drawn disabled.
        assertNull(cloud.microphoneChoice(frameOf("id" to "b", "hardware" to mapOf("platform" to "raspberry-pi-64"))))
        val old = frameOf(
            "id" to "c", "frameos_version" to "2026.12.6",
            "hardware" to mapOf("platform" to "raspberry-pi-64", "soundInputs" to listOf(mapOf("id" to "alsa:Mic", "kind" to "usb"))),
        )
        assertEquals("The microphone's settings need FrameOS 2026.12.7 or newer on the frame.", cloud.microphoneChoice(old)?.disabledReason)
        // An ESP32 by what it reports or its preset: no input to pick.
        val board = frameOf(
            "id" to "d", "frameos_version" to "2026.12.7",
            "hardware" to mapOf("platform" to "esp32-s3", "sounds" to false, "microphone" to true),
        )
        assertEquals(false, cloud.microphoneChoice(board)?.linux)
        assertNull(cloud.soundChoice(board))
        assertEquals(24, FrameSound.gain(JsonValue.of(30)))
        assertEquals(0, FrameSound.gain(null))
        assertEquals(-12, FrameSound.gain(JsonValue.of(-20)))
        assertEquals(listOf("+6 dB", "0 dB", "-3 dB"), listOf(6, 0, -3).map { FrameSound.gainLabel(it) })
        // The route goes whole: both outputs, an input only when chosen.
        assertEquals(JsonValue.of(mapOf("media" to "", "feedback" to "")), FrameSound.wholeRoute("", "", "", ""))
        assertEquals(
            JsonValue.of(mapOf("media" to "a", "feedback" to "", "voice" to "pdm")),
            FrameSound.wholeRoute("a", "", "", "pdm"),
        )
    }

    @Test
    fun `a backend keeps the microphone in device_config`() {
        val backend = serviceOf(PlaneKind.BACKEND)
        val pi = frameOf(
            "id" to 5, "mode" to "rpios", "device_config" to mapOf("microphone_off" to true, "inputGain" to -6),
            "sound" to mapOf("inputs" to listOf(mapOf("id" to "alsa:Mic", "kind" to "usb", "name" to "USB microphone"))),
        )
        val choice = assertNotNull(backend.microphoneChoice(pi))
        assertTrue(choice.linux)
        assertEquals(listOf("USB microphone"), choice.inputs.map { it.name })
        assertTrue(backend.microphoneOff(pi))
        assertEquals(-6, backend.inputGain(pi))
        val body = assertNotNull(
            backend.settingsBody(
                pi,
                mapOf(
                    "microphone_off" to JsonValue.of(false),
                    "input_gain" to JsonValue.of(6),
                    "sound_route" to JsonValue.of(mapOf("media" to "", "feedback" to "", "record" to "alsa:Mic")),
                ),
            ),
        )
        val json = JsonValue.of(body)
        assertNull(json["microphone_off"])
        assertNull(json["input_gain"])
        assertEquals(JsonValue.of(false), json["device_config"]["microphoneOff"])
        assertNull(json["device_config"]["microphone_off"])
        assertEquals(JsonValue.of(6), json["device_config"]["inputGain"])
        assertEquals(JsonValue.of("alsa:Mic"), json["device_config"]["soundRoute"]["record"])
        // A Pi with no inputs said: none. An ESP32 by its preset's microphone.
        assertNull(backend.microphoneChoice(frameOf("id" to 6, "mode" to "rpios")))
        val photopainter = frameOf(
            "id" to 7, "mode" to "embedded", "embedded" to mapOf("hardwarePreset" to "waveshare_esp32_s3_photopainter"),
        )
        assertEquals(false, backend.microphoneChoice(photopainter)?.linux)
        assertNull(backend.microphoneChoice(frameOf("id" to 8, "mode" to "embedded")))
    }

    @Test
    fun `volume button actions`() {
        val press = ButtonBinding.Gesture.Button("UP", "press")
        for (kind in listOf("volumeUp", "volumeDown", "toggleMute")) {
            val rule = ButtonBindings.rule(ButtonBinding(press, kind))
            assertEquals(JsonValue.of(kind), rule["emit"])
            assertEquals(JsonValue.of(emptyMap<String, Any?>()), rule["as"])
            assertEquals(kind, ButtonBindings.binding(rule)?.kind)
        }
        val quiet = ButtonBinding(press, "setVolume", volume = 20)
        val rule = ButtonBindings.rule(quiet)
        assertEquals(JsonValue.of(mapOf("volume" to 20)), rule["as"])
        assertEquals(quiet, ButtonBindings.binding(rule))
        assertEquals("Set volume: 20%", ButtonBindings.actionTitle(quiet))
        assertEquals(
            listOf("Volume up", "Volume down", "Set volume", "Mute on/off"),
            ButtonBindings.soundActionKinds.map { ButtonBindings.actionTitles[it] },
        )
        // A step, a mute or a volume off the scale is the owner's own rule.
        fun own(emit: String, payload: Map<String, Any?>) = JsonValue.of(
            mapOf("event" to "button", "match" to mapOf("label" to "UP", "action" to "press"), "emit" to emit, "as" to payload),
        )
        assertNull(ButtonBindings.binding(own("volumeUp", mapOf("step" to 5))))
        assertNull(ButtonBindings.binding(own("setVolume", mapOf("volume" to 101))))
        assertFalse(ButtonBindings.supportsVolumeActions(frameOf("id" to "a", "frameos_version" to "2026.12.6"), cloud = true))
        assertTrue(ButtonBindings.supportsVolumeActions(frameOf("id" to "b"), cloud = false))
    }
}
