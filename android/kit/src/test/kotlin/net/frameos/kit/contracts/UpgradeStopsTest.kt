package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string

/**
 * The Android runner of docs/upgrade-stops-fixtures.json
 * (docs/upgrade-stops.md): the same cases the backend, the Linux runtime and
 * the SPA replay, and the `notice` the app shows before an update.
 */
class UpgradeStopsTest {
    private val fixtures = RepoFixtures.json("docs/upgrade-stops-fixtures.json")

    private fun stops(value: JsonValue?) = UpgradeStops.parse(jsonObject("stops" to value))

    private fun json(stops: List<UpgradeStop>) = JsonValue.of(
        stops.map { mapOf("version" to it.version, "components" to it.components, "reason" to it.reason) },
    )

    @Test
    fun `next and between`() {
        for (case in RepoFixtures.cases(fixtures, "next", atLeast = 10)) {
            val name = case["name"].string
            val from = case["from"].string
            val to = case["to"].string.orEmpty()
            val component = case["component"].string.orEmpty()
            val table = stops(case["stops"])
            assertEquals(case["next"].string, UpgradeStops.next(from, to, component, table), name)
            assertEquals(
                case["between"].items.map { it.string }, UpgradeStops.between(from, to, component, table).map { it.version }, name,
            )
        }
    }

    @Test
    fun `merge and parse`() {
        for (case in RepoFixtures.cases(fixtures, "merge")) {
            assertEquals(case["merged"], json(UpgradeStops.merge(stops(case["a"]), stops(case["b"]))), case["name"].string)
        }
        for (case in RepoFixtures.cases(fixtures, "parse")) {
            assertEquals(case["stops"], json(UpgradeStops.parse(case["document"])), case["name"].string)
        }
    }

    @Test
    fun `notice, word for word the SPA's`() {
        for (case in RepoFixtures.cases(fixtures, "notice", atLeast = 5)) {
            val notice = UpgradeStops.notice(
                case["from"].string, case["to"].string, case["component"].string.orEmpty(), stops(case["stops"]),
            )
            assertEquals(case["notice"].strictString, notice, case["name"].string)
        }
    }

    /** GET /api/frames/firmware on both planes: `release` and `upgrade_stops`. */
    @Test
    fun `a release listing carries the table`() {
        val stop = mapOf("version" to "2026.12.1", "components" to listOf("esp32"), "reason" to "Moves the state partition.")
        val listing = ReleaseListing(jsonObject("release" to "v2027.2.1", "upgrade_stops" to listOf(stop)))
        assertEquals("v2027.2.1", listing.release)
        assertEquals(listOf("2026.12.1"), listing.upgradeStops.map { it.version })
        assertEquals(emptyList(), ReleaseListing(jsonObject()).upgradeStops)
    }
}
