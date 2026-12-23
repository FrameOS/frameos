package net.frameos.kit.contracts

import kotlin.math.abs
import kotlin.math.max
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.isNull
import net.frameos.kit.core.items
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictNumber
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string

/**
 * The Android runner of docs/battery-fixtures.json (the SPA's is
 * cloud/apps/auth-web/src/test/shared-spa/battery-fixtures.test.ts, the iOS
 * app's BatteryFixtureTests.swift), and of the `couldRenderOnServer` section
 * of docs/render-on-server-fixtures.json.
 */
class BatteryForecastTest {
    private val fixtures = RepoFixtures.json("docs/battery-fixtures.json")

    /** Numbers to 1e-9 relative, as the SPA's runner holds them. */
    private fun close(actual: Double?, expected: JsonValue?, label: String) {
        val want = expected.strictNumber
        if (want == null) {
            assertNull(actual, "$label: expected none")
            return
        }
        if (actual == null) fail("$label: expected $want, got none")
        assertTrue(abs(actual - want) <= 1e-9 * max(1.0, abs(want)), "$label: $actual vs $want")
    }

    @Test
    fun `words and steps`() {
        for (case in RepoFixtures.cases(fixtures, "tone", atLeast = 5)) {
            assertEquals(case["expect"].string, BatteryTone.of(case["percent"].double!!).wire, case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "formatCycle", atLeast = 5)) {
            assertEquals(case["expect"].string, BatteryModel.formatCycle(case["seconds"].double!!), case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "formatRemaining", atLeast = 5)) {
            assertEquals(case["expect"].string, BatteryModel.formatRemaining(case["hours"].double!!), case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "formatDrain", atLeast = 5)) {
            assertEquals(case["expect"].string, BatteryModel.formatDrain(case["perDay"].double!!), case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "statusWord", atLeast = 5)) {
            val status = BatteryPowerStatus.ofWire(case["status"].strictString)
            val tone = assertNotNull(BatteryTone.ofWire(case["tone"].string))
            assertEquals(case["expect"].string, BatteryModel.statusWord(status, tone), case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "forecastReason", atLeast = 5)) {
            val reason = BatteryNoForecastReason.ofWire(case["reason"].strictString)
            assertEquals(case["expect"].string, BatteryModel.reasonText(reason, case["loading"].bool == true), case.encode())
        }
        for (case in RepoFixtures.cases(fixtures, "cycleOptions", atLeast = 3)) {
            val observed = case["observed"].strictNumber
            val options = BatteryModel.cycleOptions(observed)
            assertEquals(case["options"].items.map { it.double }, options, case.encode())
            assertEquals(case["nearest"].double, BatteryModel.nearestCycleOption(options, observed), case.encode())
        }
    }

    @Test
    fun `misread flags`() {
        for (case in RepoFixtures.cases(fixtures, "misreadFlags", atLeast = 3)) {
            val values = case["values"].items.map { it.strictNumber }
            assertEquals(case["expect"].items.map { it.bool }, BatteryModel.misreadFlags(values, case["floor"].double!!), case.encode())
        }
    }

    @Test
    fun `newest percent`() {
        for (case in RepoFixtures.cases(fixtures, "newestPercent", atLeast = 6)) {
            val metrics = case["metrics"].items.map { BatteryMetric(it["timestamp"].string.orEmpty(), it["metrics"].obj.orEmpty()) }
            assertEquals(case["expect"].int, BatteryModel.percent(BatteryModel.newestReading(metrics)), case["comment"].string)
        }
    }

    @Test
    fun `wake settings`() {
        for (case in RepoFixtures.cases(fixtures, "wakeSettings", atLeast = 5)) {
            val label = case["comment"].string.orEmpty()
            val settings = BatteryModel.wakeSettings(case["frame"].obj.orEmpty())
            close(settings.checkInSeconds, case["expect"]["checkInSeconds"], "$label: checkIn")
            close(settings.renderSeconds, case["expect"]["renderSeconds"], "$label: render")
        }
    }

    @Test
    fun analysis() {
        for (case in RepoFixtures.cases(fixtures, "analysis", atLeast = 9)) {
            val name = case["name"].string.orEmpty()
            val want = case["expect"]
            val now = case["now"].double!!
            val metrics = case["metrics"].items.map { BatteryMetric(it["timestamp"].string.orEmpty(), it["metrics"].obj.orEmpty()) }
            val analysis = BatteryModel.analyze(metrics, case["frame"].obj.orEmpty())

            assertEquals(want["samples"].int, analysis.samples.size, "$name: samples")
            assertEquals(want["misreadCount"].int, analysis.misreadCount, "$name: misreadCount")
            val latest = want["latest"]
            if (latest != null && !latest.isNull) {
                close(analysis.latest?.t, latest["t"], "$name: latest.t")
                close(analysis.latest?.percent, latest["percent"], "$name: latest.percent")
                close(analysis.latest?.millivolts, latest["millivolts"], "$name: latest.millivolts")
                assertEquals(latest["wakeCause"].strictString, analysis.latest?.wakeCause, "$name: wakeCause")
            } else {
                assertNull(analysis.latest, "$name: no latest")
            }
            val tone = BatteryTone.of(analysis.latest?.percent ?: 0.0)
            val status = BatteryModel.powerStatus(analysis.latest)
            assertEquals(want["tone"].string, tone.wire, "$name: tone")
            assertEquals(want["powerStatus"].strictString, status?.wire, "$name: powerStatus")
            assertEquals(want["statusWord"].string, BatteryModel.statusWord(status, tone), "$name: statusWord")

            val segment = want["segment"]
            if (segment != null && !segment.isNull) {
                close(analysis.segment?.start, segment["start"], "$name: segment.start")
                close(analysis.segment?.end, segment["end"], "$name: segment.end")
                assertEquals(segment["samples"].int, analysis.segment?.samples?.size, "$name: segment.samples")
                close(analysis.segment?.startPercent, segment["startPercent"], "$name: segment.startPercent")
                close(analysis.segment?.endPercent, segment["endPercent"], "$name: segment.endPercent")
            } else {
                assertNull(analysis.segment, "$name: no segment")
            }
            val pace = want["pace"]
            if (pace != null && !pace.isNull) {
                close(analysis.pace?.start, pace["start"], "$name: pace.start")
                assertEquals(pace["samples"].int, analysis.pace?.samples?.size, "$name: pace.samples")
            } else {
                assertNull(analysis.pace, "$name: no pace")
            }
            close(analysis.cadence.cycleSeconds, want["cadence"]["cycleSeconds"], "$name: cycleSeconds")
            close(analysis.cadence.awakeSeconds, want["cadence"]["awakeSeconds"], "$name: awakeSeconds")
            close(analysis.sceneSeconds, want["sceneSeconds"], "$name: sceneSeconds")
            assertEquals(want["deepSleep"].bool, analysis.deepSleep, "$name: deepSleep")
            close(analysis.drainPerDay, want["drainPerDay"], "$name: drainPerDay")
            assertEquals(want["confidence"].string, analysis.confidence.wire, "$name: confidence")
            assertEquals(want["reason"].strictString, analysis.reason?.wire, "$name: reason")
            assertEquals(want["reasonText"].string, BatteryModel.reasonText(analysis.reason, false), "$name: reasonText")
            assertEquals(
                want["basis"].strictString, analysis.drainPerDay?.let { BatteryModel.basis(analysis) }, "$name: basis",
            )

            val options = BatteryModel.cycleOptions(analysis.cadence.cycleSeconds)
            assertEquals(want["cycleOptions"].items.map { it.double }, options, "$name: cycleOptions")
            assertEquals(want["observedCycle"].double, BatteryModel.nearestCycleOption(options, analysis.cadence.cycleSeconds), "$name: observedCycle")
            val forecasts = want["forecasts"].items
            assertEquals(options.size, forecasts.size, "$name: one forecast per option")
            options.zip(forecasts).forEach { (cycle, expected) ->
                val forecast = BatteryModel.forecast(analysis, cycle, now)
                val at = "$name: forecast at $cycle"
                if (expected.isNull) {
                    assertNull(forecast, at)
                    return@forEach
                }
                assertEquals(expected["cycleSeconds"].double, forecast?.cycleSeconds, at)
                close(forecast?.drainPerDay, expected["drainPerDay"], at)
                close(forecast?.hoursRemaining, expected["hoursRemaining"], at)
                close(forecast?.emptyAt, expected["emptyAt"], at)
            }
            for (expected in want["serverRender"].items) {
                val cycle = expected["cycleSeconds"].double!!
                val offer = BatteryModel.serverRenderForecast(analysis, cycle, now)
                val at = "$name: server render at $cycle"
                if (expected.obj.orEmpty().containsKey("offer")) {
                    assertNull(offer, at)
                    continue
                }
                close(offer?.awakeSeconds, expected["awakeSeconds"], at)
                close(offer?.serverAwakeSeconds, expected["serverAwakeSeconds"], at)
                close(offer?.sceneSeconds, expected["sceneSeconds"], at)
                close(offer?.current?.hoursRemaining, expected["currentHours"], at)
                close(offer?.server?.hoursRemaining, expected["serverHours"], at)
                close(offer?.gain, expected["gain"], at)
            }
        }
    }

    @Test
    fun `could render on server`() {
        val corpus = RepoFixtures.json("docs/render-on-server-fixtures.json")
        for (case in RepoFixtures.cases(corpus, "couldRenderOnServer", atLeast = 10)) {
            val plane = assertNotNull(PlaneKind.of(case["plane"].string))
            assertEquals(case["expect"].bool, RenderOnServer.couldRenderOnServer(case["frame"].obj.orEmpty(), plane), case.encode())
        }
    }

    /** The sheet's own words, as the SPA's popover writes them inline. */
    @Test
    fun `sheet words`() {
        assertEquals("3.96 V", BatteryModel.voltsText(3955.0))
        assertEquals("4.10 V", BatteryModel.voltsText(4100.0))
        assertEquals("×1.8", BatteryModel.ratioText(1.84))
        assertEquals("×13", BatteryModel.ratioText(12.5))
        assertEquals("30 days", BatteryModel.formatExtra(30.0 * 24))
        assertEquals("over a year", BatteryModel.formatExtra(10_000.0))
        val forecast = BatteryForecastResult(1800.0, 4.0, 400.0, 0.0)
        val offer = ServerRenderForecast(43.6, 25.5, 21.1, forecast, forecast, 0.5)
        assertEquals(
            "The scene takes about 21 s of every wake on the frame. If FrameOS Cloud drew the picture, the frame would only download it: " +
                "about 26 s awake per wake instead of 44 s. It counts as one of your plan's cloud-rendered frames.",
            BatteryModel.serverRenderText(offer, "FrameOS Cloud", cloud = true),
        )
        assertTrue(BatteryModel.serverRenderText(offer, "the backend", cloud = false).endsWith("instead of 44 s."))
    }

    @Test
    fun `chart helpers`() {
        val samples = List(700) { BatterySample(t = it * 60_000.0, percent = 90 - it / 100.0) }
        val points = BatteryModel.chartPoints(samples)
        assertEquals(BatteryModel.MAX_CHART_POINTS + 1, points.size)
        assertEquals(samples.first(), points.first())
        assertEquals(samples.last(), points.last())

        val latest = BatterySample(t = 0.0, percent = 50.0)
        val forecast = BatteryForecastResult(900.0, 10.0, 120.0, 120 * 3_600_000.0)
        val full = assertNotNull(BatteryModel.forecastLine(forecast, latest, 200 * 3_600_000.0))
        assertEquals(BatteryPoint(forecast.emptyAt, 0.0), full.second)
        val cut = assertNotNull(BatteryModel.forecastLine(forecast, latest, 60 * 3_600_000.0))
        assertEquals(BatteryPoint(60 * 3_600_000.0, 25.0), cut.second)
    }
}
