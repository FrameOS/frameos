package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.frameOf

/** The Android runner of docs/frame-update-fixtures.json, and what the app says from it. */
class FrameUpdateTest {
    private val fixtures = RepoFixtures.json("docs/frame-update-fixtures.json")
    private val now = assertNotNull(FrameTime.parse(fixtures["now"]))
    private val latest = assertNotNull(fixtures["latestRelease"].string)
    private val backendVersion = assertNotNull(fixtures["backendVersion"].string)

    @Test
    fun `frame update corpus`() {
        for (case in RepoFixtures.cases(fixtures, "verb", atLeast = 4)) {
            val plane = assertNotNull(PlaneKind.of(case["plane"].string))
            assertEquals(case["expect"].strictString, FrameUpdate.verb(frameOf(case["frame"]), plane)?.wire, case["name"].string)
        }
        for (case in RepoFixtures.cases(fixtures, "inFlight", atLeast = 4)) {
            assertEquals(case["expect"].bool, FrameUpdate.inFlight(frameOf(case["frame"]), now), case["name"].string)
        }
        for (case in RepoFixtures.cases(fixtures, "pending", atLeast = 4)) {
            val plane = assertNotNull(PlaneKind.of(case["plane"].string))
            val target = if (plane == PlaneKind.CLOUD) latest else backendVersion
            val pending = FrameUpdate.pending(frameOf(case["frame"]), plane, target)
            assertEquals(case["expect"]["from"].string, pending?.from, case["name"].string)
            assertEquals(case["expect"]["to"].string, pending?.to, case["name"].string)
        }
        for (case in RepoFixtures.cases(fixtures, "updateAll")) {
            val plane = assertNotNull(PlaneKind.of(case["plane"].string))
            val stops = UpgradeStops.parse(jsonObject("stops" to case["stops"]))
            val releases = FrameReleases(plane, latest, stops, backendVersion)
            val waiting = releases.needing(case["frames"].items.map(::frameOf), now)
            assertEquals(case["expect"]["ids"].items.map { it.string }, waiting.map { it.id }, case["name"].string)
            assertEquals(case["expect"]["title"].string, releases.updateAllTitle(waiting), case["name"].string)
        }
    }

    @Test
    fun `nothing is offered before the plane answered`() {
        val behind = frameOf("id" to "a", "frameos_version" to "2026.12.1", "connected" to true)
        assertNull(FrameReleases(PlaneKind.CLOUD).offer(behind))
        assertEquals(emptyList(), FrameReleases(PlaneKind.CLOUD).needing(listOf(behind)))
        val pi = frameOf("id" to 1, "last_successful_deploy" to mapOf("frameos_version" to "2026.12.1"))
        assertNull(FrameReleases(PlaneKind.BACKEND, release = "v2026.12.3").offer(pi))
    }

    /**
     * The frame page names what the update installs: the newest release, but
     * for a full deploy, which brings the backend's own version.
     */
    @Test
    fun `an offer names what is installed`() {
        val backend = FrameReleases(PlaneKind.BACKEND, "v2026.12.3", backendVersion = "2026.12.2")
        val deployed = "last_successful_deploy" to mapOf("frameos_version" to "2026.12.1")
        assertEquals(
            FrameReleases.Offer(FrameUpdate.Verb.FULL_DEPLOY, "2026.12.1", "2026.12.2"), backend.offer(frameOf("id" to 1, deployed)),
        )
        val board = frameOf("id" to 2, "mode" to "embedded", "embedded" to mapOf("platform" to "esp32-s3"), deployed)
        assertEquals(FrameReleases.Offer(FrameUpdate.Verb.EMBEDDED_OTA, "2026.12.1", "2026.12.3"), backend.offer(board))

        val stops = listOf(UpgradeStop("2026.12.2", listOf("linux"), "Moves the state folder."))
        val stopped = FrameReleases(PlaneKind.CLOUD, "v2026.12.3", stops)
            .offer(frameOf("id" to "a", "frameos_version" to "2026.12.1", "hardware" to mapOf("platform" to "buildroot")))
        assertEquals("2026.12.3", stopped?.to)
        assertEquals(
            "This update installs FrameOS 2026.12.2 first: it has to run before anything newer. Moves the state folder. " +
                "Update again once it runs to get 2026.12.3.",
            stopped?.notice,
        )
    }
}
