package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.string
import net.frameos.kit.frameOf

/**
 * The Android runner of docs/frame-status-fixtures.json (the SPA's is
 * cloud/apps/auth-web/src/test/shared-spa/frame-status-fixtures.test.ts) and
 * of the reader sections of docs/deploy-progress-fixtures.json.
 */
class FrameStatusTest {
    private val fixtures = RepoFixtures.json("docs/frame-status-fixtures.json")
    private val now = assertNotNull(FrameTime.parse(fixtures["now"]))

    @Test
    fun `frame status corpus`() {
        for (case in RepoFixtures.cases(fixtures, "cases", atLeast = 10)) {
            val name = case["name"].string
            val plane = assertNotNull(PlaneKind.of(case["plane"].string), name)
            val frame = frameOf(case["frame"])
            val expect = case["expect"]
            assertEquals(expect["label"].string, FrameStatus.label(frame, now), "$name: label")
            assertEquals(expect["activity"].string, FrameStatus.activity(frame, plane, now), "$name: activity")
            assertEquals(expect["active"].bool, FrameStatus.isActive(frame, now), "$name: active")

            val deploy = DeployProgress.view(frame, now)
            assertEquals(expect["deploy"]["status"].string, deploy?.status?.wire, "$name: deploy status")
            assertEquals(expect["deploy"]["label"].string, deploy?.label, "$name: deploy label")
            assertEquals(expect["deploy"]["caption"].string, deploy?.caption, "$name: deploy caption")
            assertEquals(expect["deploy"]["percent"].int, deploy?.percent, "$name: deploy percent")

            val firmware = FrameStatus.firmwareUpdate(frame, now)
            assertEquals(expect["firmware"]["kind"].string, firmware?.kind?.wire, "$name: firmware kind")
            assertEquals(expect["firmware"]["label"].string, firmware?.label, "$name: firmware label")
            assertEquals(expect["firmware"]["percent"].int, firmware?.percent, "$name: firmware percent")
        }
    }

    /** The frames list's order (the SPA's groupFramesByStatus). */
    @Test
    fun `frame groups corpus`() {
        for (case in RepoFixtures.cases(fixtures, "groups", atLeast = 2)) {
            val groups = FrameGroups.byStatus(case["frames"].items.map(::frameOf), now)
            val expected = case["expect"].items.map { group -> group["key"].string to group["ids"].items.map { it.string } }
            assertEquals(expected, groups.map { group -> group.key to group.frames.map { it.id } }, case["name"].string)
        }
    }

    /** The `stale` and `percent` sections, as the SPA's deploy-progress.test.tsx replays them. */
    @Test
    fun `deploy progress reader sections`() {
        val fixtures = RepoFixtures.json("docs/deploy-progress-fixtures.json")
        val now = assertNotNull(FrameTime.parse("2026-10-12T12:00:00Z"))
        fun view(case: JsonValue, ageSeconds: Double): DeployProgressView? {
            val record = mapOf(
                "id" to "deploy:1", "kind" to case["kind"], "stage" to case["stage"], "status" to (case["status"] ?: "running"),
                "started_at" to FrameTime.iso(now - (ageSeconds + 60) * 1000), "at" to FrameTime.iso(now - ageSeconds * 1000),
                "progress" to case["progress"],
            )
            val wake = case["nextWakeInSeconds"].double?.let { FrameTime.iso(now + it * 1000) }
            return DeployProgress.view(frameOf("id" to "f1", "deploy_progress" to record, "next_wake_at" to wake), now)
        }
        for (case in RepoFixtures.cases(fixtures, "stale")) {
            // A finished record is never "stale": the view forgets it on its
            // own clock, which these cases do not pin (the SPA skips them too).
            if (case["status"] != null) continue
            val age = assertNotNull(case["ageSeconds"].double)
            assertEquals(case["expect"].bool, view(case, age) == null, "stale: ${case.encode()}")
        }
        for (case in RepoFixtures.cases(fixtures, "percent")) {
            assertEquals(case["expect"].int, view(case, 5.0)?.percent, "percent: ${case.encode()}")
        }
    }

    @Test
    fun `timestamps parse like the SPA`() {
        val base = assertNotNull(FrameTime.parse("2026-10-12T12:00:00Z"))
        for (text in listOf("2026-10-12T12:00:00", "2026-10-12T14:00:00+02:00", "2026-10-12T14:00:00+0200", "2026-10-12 12:00:00")) {
            assertEquals(base, FrameTime.parse(text), text)
        }
        assertEquals(base + 500, FrameTime.parse("2026-10-12T12:00:00.500000"))
        assertEquals(base, FrameTime.parse(JsonValue.Num(base)))
        for (text in listOf("nonsense", "", "2026-13-45T00:00:00Z", "2026-10-12T25:00:00Z", null)) assertNull(FrameTime.parse(text), text)
    }

    @Test
    fun `names sort as a person lists them`() {
        val names = listOf("kitchen 10", "Élan", "Kitchen 2", "_tmp", "2nd floor", "attic", "kitchen 02b", "Zoo", "10th")
        assertEquals(
            listOf("_tmp", "2nd floor", "10th", "attic", "Élan", "Kitchen 2", "kitchen 02b", "kitchen 10", "Zoo"),
            names.sortedWith(NaturalOrder),
        )
    }

    @Test
    fun `the corpus's absent words are absent, not null`() {
        // assertEquals(null, null) above would also pass for a section that went away.
        val cases = RepoFixtures.cases(fixtures, "cases")
        assertNotNull(cases.firstOrNull { it["expect"]["deploy"].nonNull != null })
        assertNotNull(cases.firstOrNull { it["expect"]["firmware"].nonNull != null })
    }
}
