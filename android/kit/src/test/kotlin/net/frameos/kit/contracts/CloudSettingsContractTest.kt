package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import net.frameos.kit.core.int
import net.frameos.kit.frameOf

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
}
