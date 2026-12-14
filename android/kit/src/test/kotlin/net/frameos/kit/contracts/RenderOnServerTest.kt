package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.frameOf
import net.frameos.kit.serviceOf
import net.frameos.kit.services.CpuModeChoice
import net.frameos.kit.services.cpuMode
import net.frameos.kit.services.cpuModeChoice
import net.frameos.kit.services.renderMode
import net.frameos.kit.services.renderOnServerChoice

/**
 * The Android runner of docs/render-on-server-fixtures.json, and what the
 * settings offer from it on each plane ("Render scenes", "Processor speed").
 */
class RenderOnServerTest {
    private val fixtures = RepoFixtures.json("docs/render-on-server-fixtures.json")

    @Test
    fun `render on server corpus`() {
        for (case in RepoFixtures.cases(fixtures, "canRenderItself", atLeast = 5)) {
            assertEquals(case["expect"].bool, RenderOnServer.canRenderItself(case["hardware"]), case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "cloudRenderMode")) {
            val frame = case["frame"]
            assertEquals(case["expect"].string, RenderOnServer.cloudMode(frame["render_mode"], frame["hardware"]).wire, case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "backendRenderMode")) {
            val frame = case["frame"]
            assertEquals(case["expect"].string, RenderOnServer.backendMode(frame["device_config"], frame["embedded"]).wire, case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "backendBoards")) {
            val platform = case["platform"].strictString
            assertEquals(case["powerProfile"].strictString, RenderOnServer.backendPowerProfile(platform), case.encode())
            assertEquals(case["offersRenderOnServer"].bool, RenderOnServer.backendOffers(platform), case.encode())
        }
    }

    @Test
    fun `the cloud offers it on an S3`() {
        val cloud = serviceOf(PlaneKind.CLOUD)
        fun cloudFrame(version: String?, vararg hardware: Pair<String, Any?>) =
            frameOf("id" to "a", "frameos_version" to version, "hardware" to hardware.toMap())
        val s3 = cloudFrame("2026.11.7", "platform" to "esp32-s3", "cpuMhz" to 160)
        val choice = assertNotNull(cloud.renderOnServerChoice(s3))
        assertEquals("FrameOS Cloud", choice.serverName)
        assertNull(choice.disabledReason)
        assertEquals(RenderMode.LOCAL, cloud.renderMode(s3))
        assertEquals(CpuModeChoice(reportedMhz = 160), cloud.cpuModeChoice(s3))

        // The floor comes from the generated contract, not from this file.
        val since = assertNotNull(CloudSettingsContract.shared.since("render_mode", "esp32"))
        val old = cloudFrame("2026.11.6", "platform" to "esp32-s3")
        assertEquals(
            "Rendering on the server needs FrameOS $since or newer on the frame.", cloud.renderOnServerChoice(old)?.disabledReason,
        )
        assertNotNull(cloud.cpuModeChoice(old)?.disabledReason)

        // A C3 is rendered by the cloud anyway; a Pi renders itself, and its
        // processor speed is its CPU governor, on the Linux profile's floor.
        val c3 = cloudFrame("2026.11.7", "platform" to "esp32-c3")
        assertNull(cloud.renderOnServerChoice(c3))
        assertNotNull(cloud.cpuModeChoice(c3))
        val piSince = assertNotNull(CloudSettingsContract.shared.since("cpu_mode", "linux"))
        val oldPi = assertNotNull(cloud.cpuModeChoice(cloudFrame("2026.11.7", "platform" to "buildroot")))
        assertTrue(oldPi.linux)
        assertEquals("The processor speed needs FrameOS $piSince or newer on the frame.", oldPi.disabledReason)
        val pi = assertNotNull(
            cloud.cpuModeChoice(cloudFrame(piSince, "platform" to "buildroot", "cpuMhz" to 1000, "cpuGovernor" to "ondemand")),
        )
        assertNull(pi.disabledReason)
        assertEquals("Last reported: 1000 MHz, the ondemand governor.", pi.reported)
        assertEquals(CpuModeChoice.options.map { it.value }, pi.choices.map { it.value })
        assertNull(cloud.cpuModeChoice(cloudFrame(piSince, "platform" to "virtual")))

        val remote = frameOf("hardware" to mapOf("platform" to "esp32-s3"), "render_mode" to "remote", "cpu_mode" to "performance")
        assertEquals(RenderMode.REMOTE, cloud.renderMode(remote))
        assertEquals("performance", cloud.cpuMode(remote))
    }

    @Test
    fun `a backend offers it on an embedded S3`() {
        val backend = serviceOf(PlaneKind.BACKEND)
        fun board(platform: String, config: Map<String, Any>? = null) =
            frameOf("mode" to "embedded", "embedded" to mapOf("platform" to platform), "device_config" to config)
        val s3 = board("esp32-s3", mapOf("renderMode" to "remote", "cpu_mode" to "battery"))
        val choice = assertNotNull(backend.renderOnServerChoice(s3))
        assertEquals("the backend", choice.serverName)
        assertNull(choice.disabledReason)
        assertNull(choice.note)
        assertEquals(RenderMode.REMOTE, backend.renderMode(s3))
        assertEquals("battery", backend.cpuMode(s3))
        assertEquals(CpuModeChoice(), backend.cpuModeChoice(s3))
        assertNull(backend.renderOnServerChoice(board("esp32-c3")))
        assertNotNull(backend.cpuModeChoice(board("esp32-c3")))
        for (platform in listOf("pico-2w", "virtual")) {
            assertNull(backend.renderOnServerChoice(board(platform)))
            assertNull(backend.cpuModeChoice(board(platform)))
        }
        // A Pi's processor speed is its CPU governor, kept in device_config as
        // an ESP32's clock is, and deployed in frame.json.
        val pi = frameOf("mode" to "rpios", "device_config" to mapOf("cpuMode" to "performance"))
        assertNull(backend.renderOnServerChoice(pi))
        assertEquals(true, backend.cpuModeChoice(pi)?.linux)
        assertEquals("performance", backend.cpuMode(pi))
        assertFalse(backend.cpuMode(frameOf("device_config" to mapOf("cpuMode" to "warp"))) == "warp")
    }
}
