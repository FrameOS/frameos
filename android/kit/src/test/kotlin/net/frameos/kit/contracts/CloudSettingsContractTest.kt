package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.int
import net.frameos.kit.frameOf
import net.frameos.kit.serviceOf
import net.frameos.kit.services.cpuModeChoice
import net.frameos.kit.services.editableSettings
import net.frameos.kit.services.epaperWaveformChoice
import net.frameos.kit.services.eventMapLimit
import net.frameos.kit.services.freshMetricsNote
import net.frameos.kit.services.microphoneChoice
import net.frameos.kit.services.offersDisplayPower
import net.frameos.kit.services.offersFiles
import net.frameos.kit.services.offersFreshMetrics
import net.frameos.kit.services.offersLanAccess
import net.frameos.kit.services.offersSchedule
import net.frameos.kit.services.renderOnServerChoice
import net.frameos.kit.services.soundChoice
import net.frameos.kit.services.thinClientNote

/**
 * The generated cloud settings table decodes, and gates keys by profile and
 * firmware the way the SPA's cloudFrameSettings.ts does.
 */
class CloudSettingsContractTest {
    private val contract = CloudSettingsContract.shared

    @Test
    fun `keys are gated by profile and firmware`() {
        val oldLinux = contract.keys("linux", "2026.8.1")
        assertTrue("rotate" in oldLinux && "interval" !in oldLinux && "render_scale" !in oldLinux)
        val newLinux = contract.keys("linux", "2026.11.6")
        assertTrue("render_scale" in newLinux && "flip" in newLinux && "deep_sleep" !in newLinux)
        val esp32 = contract.keys("esp32", "2026.11.6")
        assertTrue("deep_sleep" in esp32 && "flip" !in esp32)
        // Companion keys ride along with their key, never on their own.
        assertFalse("timezone_data" in esp32)
        // No version reported: only the ungated keys; a dev build: all.
        assertFalse("render_scale" in contract.keys("linux", null))
        assertTrue("render_scale" in contract.keys("linux", "dev-build"))
        assertEquals(listOf(0, 90, 180, 270), contract.options("rotate").map { it.int })
        assertEquals(12, contract.maxItems("event_map", "esp32"))
        assertEquals(32, contract.maxItems("event_map", "linux"))
    }

    @Test
    fun `a frame's profile`() {
        assertEquals("esp32", CloudSettingsContract.profile(frameOf("hardware" to mapOf("platform" to "esp32-s3"))))
        assertEquals("linux", CloudSettingsContract.profile(frameOf("hardware" to mapOf("platform" to "buildroot"))))
    }

    /**
     * A Pico on FrameOS Cloud (the contract's thin `pico` profile): the cloud
     * refuses a whole push with one key the profile does not take, so the
     * form offers the profile's keys alone, and the page only what the board
     * serves. The iOS kit's aPicoOnTheCloudTakesItsOwnProfile.
     */
    @Test
    fun `a Pico on the cloud takes its own profile`() {
        val pico = frameOf(
            "id" to "p", "frameos_version" to "2026.12.11",
            "hardware" to mapOf(
                "platform" to "pico-2w", "hardwarePreset" to "pimoroni_inky_frame_7_3_pico2", "device" to "EPD_7in3f",
                "panel" to "EPD_7in3f", "width" to 800, "height" to 480, "localRenderSupported" to false, "renderMode" to "remote",
            ),
        )
        assertTrue(pico.isPico && pico.isEmbedded)
        assertEquals("pico", CloudSettingsContract.profile(pico))
        assertEquals("pico", CloudSettingsContract.profile(frameOf("id" to "q", "hardware" to mapOf("platform" to "Pico-W"))))
        // Its keys need no firmware floor: a board that said no version takes them too.
        val keys = setOf(
            "name", "rotate", "render_scale", "timezone", "debug", "palette", "colors", "event_map", "deep_sleep", "deep_sleep_on_battery",
        )
        assertEquals(keys, contract.keys(pico))
        assertEquals(keys, contract.keys("pico", null))
        assertTrue(contract.takes("rotate", pico) && !contract.takes("volume", pico))

        val cloud = serviceOf(PlaneKind.CLOUD)
        assertEquals(setOf("rotate", "render_scale", "timezone", "debug", "deep_sleep", "deep_sleep_on_battery"), cloud.editableSettings(pico))
        // What its profile has no key for is not offered, never drawn disabled
        // with a firmware to wait for.
        assertNull(cloud.cpuModeChoice(pico))
        assertNull(cloud.soundChoice(pico))
        assertNull(cloud.microphoneChoice(pico))
        assertNull(cloud.renderOnServerChoice(pico))
        assertNull(cloud.epaperWaveformChoice(pico))
        assertFalse(FrameSound.present(pico, PlaneKind.CLOUD) || FrameSound.hears(pico, PlaneKind.CLOUD))
        assertEquals(contract.maxItems("event_map", "linux"), cloud.eventMapLimit(pico))

        // The verbs it serves, and what the page offers by them.
        assertTrue(contract.serves("render", pico) && contract.serves("reboot", pico))
        assertTrue(contract.serves("set_settings", pico) && contract.serves("scene_event", pico))
        assertFalse(contract.serves("set_schedule", pico) || contract.serves("assets_list", pico))
        // A verb the table lists for nobody is nobody's to refuse here.
        assertTrue(contract.serves("no_such_verb", pico))
        assertFalse(cloud.offersSchedule(pico) || cloud.offersFiles(pico) || cloud.offersDisplayPower(pico))
        assertFalse(cloud.offersLanAccess(pico) || cloud.offersFreshMetrics(pico))
        assertTrue("FrameOS Cloud draws this frame's scenes" in assertNotNull(cloud.thinClientNote(pico)))
        assertTrue(assertNotNull(cloud.freshMetricsNote(pico)).startsWith("A Pico sends a metrics sample by itself"))
        // No update from the plane: a .uf2 is copied onto the board.
        assertNull(FrameUpdate.verb(pico, PlaneKind.CLOUD))
        assertNull(FrameReleases(PlaneKind.CLOUD, release = "2026.12.20").offer(pico))
    }

    /** The frames there were keep what they had. The iOS kit's theOtherFramesKeepTheirPages. */
    @Test
    fun `the other frames keep their pages`() {
        val cloud = serviceOf(PlaneKind.CLOUD)
        val backend = serviceOf(PlaneKind.BACKEND)
        val esp = frameOf("id" to "a", "hardware" to mapOf("platform" to "esp32-s3"), "frameos_version" to "2026.12.10")
        val pi = frameOf("id" to "b", "hardware" to mapOf("platform" to "raspberry-pi-64"), "frameos_version" to "2026.12.10")
        for (frame in listOf(esp, pi)) {
            assertTrue(cloud.offersSchedule(frame) && cloud.offersFiles(frame) && cloud.offersLanAccess(frame))
            assertTrue(cloud.offersFreshMetrics(frame))
            assertNull(cloud.thinClientNote(frame))
            assertNull(cloud.freshMetricsNote(frame))
            assertEquals(FrameUpdate.Verb.CLOUD_NOTIFY, FrameUpdate.verb(frame, PlaneKind.CLOUD))
            assertFalse(frame.isPico)
        }
        assertTrue(cloud.offersDisplayPower(pi) && !cloud.offersDisplayPower(esp))
        assertNotNull(cloud.cpuModeChoice(esp))
        assertNotNull(cloud.cpuModeChoice(pi))

        // A backend's Pico goes through its backend's own routes, as before:
        // the esp32 reading for what the app edits, no update from here.
        val backendPico = frameOf("id" to 17, "mode" to "embedded", "embedded" to mapOf("platform" to "pico-2w"))
        assertTrue(backendPico.isPico && backendPico.isEmbedded)
        assertEquals("esp32", CloudSettingsContract.profile(backendPico))
        assertEquals(
            setOf("rotate", "scaling_mode", "render_scale", "timezone", "frame_settings_on_screen", "debug"),
            backend.editableSettings(backendPico),
        )
        assertTrue(backend.offersSchedule(backendPico) && backend.offersFiles(backendPico) && !backend.offersLanAccess(backendPico))
        assertTrue(backend.offersFreshMetrics(backendPico))
        assertNull(backend.thinClientNote(backendPico))
        assertNull(backend.freshMetricsNote(backendPico))
        assertNull(FrameUpdate.verb(backendPico, PlaneKind.BACKEND))
        val backendPi = frameOf("id" to 1, "mode" to "rpios")
        assertTrue(backend.offersDisplayPower(backendPi) && !backend.offersDisplayPower(backendPico))
    }
}
