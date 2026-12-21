package net.frameos.kit.contracts

import java.math.BigDecimal
import java.math.RoundingMode
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.strictNumber
import net.frameos.kit.core.strictString
import net.frameos.kit.core.toDecimalOrNull
import net.frameos.kit.models.SceneIds

/*
 * What a frame's battery has been doing and how long it will last: the model
 * behind the battery sheet, a port of the SPA's battery popover
 * (frontend/src/utils/batteryForecast.ts, utils/batteryMisreads.ts and the
 * tone of components/BatteryIndicator.tsx), its words included. All three
 * replay docs/battery-fixtures.json (BatteryForecastTest here; the iOS app's
 * Contracts/BatteryForecast.swift is this file's twin). The model in one
 * line: the drain is fitted to the readings since the last charge, and a
 * deep-sleeping frame's drain scales with how much of each cycle it spends
 * awake. Times are milliseconds since the epoch, as in the SPA.
 */

/** Green down to 50, amber to 20, red below. */
enum class BatteryTone(val wire: String) {
    FULL("full"), OK("ok"), LOW("low"), CRITICAL("critical");

    companion object {
        fun of(percent: Double): BatteryTone = when {
            percent >= 80 -> FULL
            percent >= 50 -> OK
            percent >= 20 -> LOW
            else -> CRITICAL
        }

        fun ofWire(wire: String?): BatteryTone? = entries.firstOrNull { it.wire == wire }
    }
}

/** What the newest reading says of the power source: null is the cell. */
enum class BatteryPowerStatus(val wire: String) {
    CHARGING("charging"), USB("usb"), FULL("full"), PLUGGED_IN("plugged-in");

    companion object {
        fun ofWire(wire: String?): BatteryPowerStatus? = entries.firstOrNull { it.wire == wire }
    }
}

enum class BatteryConfidence(val wire: String) { NONE("none"), ROUGH("rough"), GOOD("good") }

/** Why there is no forecast. */
enum class BatteryNoForecastReason(val wire: String) {
    NO_SAMPLES("no-samples"), PLUGGED_IN("plugged-in"), TOO_FEW_SAMPLES("too-few-samples"), NO_DRAIN("no-drain");

    companion object {
        fun ofWire(wire: String?): BatteryNoForecastReason? = entries.firstOrNull { it.wire == wire }
    }
}

data class BatterySample(
    val t: Double,
    val percent: Double,
    val millivolts: Double? = null,
    val onBattery: Boolean? = null,
    val uptimeSeconds: Double? = null,
    val renders: Double? = null,
    val wakeCause: String? = null,
    val usbPower: Boolean? = null,
    val charging: Boolean? = null,
    /** How long the last pass took to make its picture, in ms. */
    val renderSceneMs: Double? = null,
)

data class DischargeSegment(
    val start: Double,
    val end: Double,
    val samples: List<BatterySample>,
    val startPercent: Double,
    val endPercent: Double,
    /** Percentage points per hour; positive means discharging. */
    val slopePerHour: Double,
)

data class BatteryCadence(val cycleSeconds: Double?, val awakeSeconds: Double?)

data class BatteryWake(val startedAt: Double, val awakeSeconds: Double?, val samples: List<BatterySample>)

data class BatteryForecastResult(
    val cycleSeconds: Double,
    /** Percentage points per day at this cadence. */
    val drainPerDay: Double,
    val hoursRemaining: Double,
    /** When the cell reaches 0% at this cadence. */
    val emptyAt: Double,
)

data class BatteryAnalysis(
    val latest: BatterySample?,
    /** Every usable sample, oldest first (misreads removed). */
    val samples: List<BatterySample>,
    val misreadCount: Int,
    /** The discharge the frame is in now: since its last charge. */
    val segment: DischargeSegment? = null,
    /** The end of [segment] the drain is fitted to: all of it, unless the pace changed on the way. */
    val pace: DischargeSegment? = null,
    /** How often it wakes and for how long, over the same stretch as the drain. */
    val cadence: BatteryCadence,
    val sceneSeconds: Double?,
    val deepSleep: Boolean,
    val drainPerDay: Double? = null,
    val confidence: BatteryConfidence = BatteryConfidence.NONE,
    val reason: BatteryNoForecastReason? = null,
)

data class ServerRenderForecast(
    val awakeSeconds: Double,
    val serverAwakeSeconds: Double,
    val sceneSeconds: Double,
    val current: BatteryForecastResult,
    val server: BatteryForecastResult,
    /** How much longer it would last: server / current - 1. */
    val gain: Double,
)

data class FrameWakeSettings(
    /** Seconds between the wakes that only fetch commands; null when off. */
    val checkInSeconds: Double?,
    /** The scene showing's seconds between renders; null when not known. */
    val renderSeconds: Double?,
)

/** One metrics sample as the planes send it: its time and its values. */
data class BatteryMetric(val timestamp: String, val metrics: Map<String, JsonValue>)

/** A point of the chart: a time and a charge. */
data class BatteryPoint(val t: Double, val percent: Double)

object BatteryModel {
    /** Deep-sleep draw as a fraction of the awake draw. */
    const val SLEEP_RATIO = 1.0 / 200
    private const val CHARGE_JUMP_PERCENT = 3.0
    private const val SEGMENT_GAP_MS = 48.0 * 60 * 60 * 1000

    /** How many recent wakes the cadence is read from. */
    const val CADENCE_WINDOW_WAKES = 12
    private const val SAME_WAKE_TOLERANCE_SECONDS = 10.0
    private const val MIN_FIT_SAMPLES = 6
    private const val MIN_FIT_HOURS = 3.0
    // A change of pace: settledPace, and the SPA file for why each is what it is.
    private const val FIT_POINT_MS = 3_600_000.0
    private const val MIN_PACE_HOURS = 24.0
    private const val MIN_PACE_POINTS = 4
    private const val STEADY_MISS_PERCENT = 1.0
    private const val PACE_CHANGE_ERROR_SHARE = 0.25
    private const val GOOD_FIT_HOURS = 24.0
    private const val GOOD_FIT_SAMPLES = 24
    const val MAX_FORECAST_HOURS = 24.0 * 365
    private const val DEFAULT_AWAKE_SECONDS = 60.0

    /** What a wake spends getting a picture its plane already drew. */
    const val SERVER_PULL_SECONDS = 3.0

    /** Rendering on the server is offered when the battery would last this much longer. */
    const val SERVER_RENDER_MIN_GAIN = 0.1
    val FORECAST_CYCLE_OPTIONS = listOf(
        60.0, 120.0, 300.0, 600.0, 900.0, 1200.0, 1800.0, 2700.0, 3600.0, 7200.0, 10800.0, 14400.0, 21600.0, 43200.0, 86400.0,
    )

    /** The history the sheet reads (the SPA's frameBatteryLogic): two weeks, at most 1000 samples. */
    const val HISTORY_WINDOW_MS = 14L * 24 * 60 * 60 * 1000
    const val HISTORY_LIMIT = 1000

    // region misreads (utils/batteryMisreads.ts)

    private const val MISREAD_NEIGHBOURS = 4
    private const val MISREAD_MIN_NEIGHBOURS = 3
    private const val MAD_SCALE = 1.4826
    private const val MAD_MULTIPLIER = 4.0
    const val MILLIVOLT_FLOOR = 200.0
    const val PERCENT_FLOOR = 20.0
    private val BATTERY_KEYS = listOf("batteryPercent", "batteryMillivolts", "onBattery")

    private fun sortedMedian(sorted: List<Double>): Double {
        val middle = sorted.size shr 1
        val upper = sorted.getOrNull(middle) ?: 0.0
        val lower = sorted.getOrNull(middle - 1) ?: upper
        return if (sorted.size % 2 == 1) upper else (lower + upper) / 2
    }

    /**
     * For each value, whether it sits implausibly far below its neighbours (a
     * one-sided Hampel filter). null carries no reading.
     */
    fun misreadFlags(values: List<Double?>, floor: Double): List<Boolean> = values.indices.map { index ->
        val value = values[index] ?: return@map false
        val neighbours = (max(0, index - MISREAD_NEIGHBOURS)..min(values.size - 1, index + MISREAD_NEIGHBOURS))
            .filter { it != index }
            .mapNotNull { values[it] }
        if (neighbours.size < MISREAD_MIN_NEIGHBOURS) return@map false
        val reference = sortedMedian(neighbours.sorted())
        val mad = sortedMedian(neighbours.map { abs(it - reference) }.sorted())
        reference - value > max(floor, MAD_MULTIPLIER * MAD_SCALE * mad)
    }

    private fun finiteNumber(value: JsonValue?): Double? = value.strictNumber?.takeIf { it.isFinite() }

    /** The samples with every battery reading its neighbours contradict stripped of its battery keys; in time order. */
    fun withoutMisreads(metrics: List<Map<String, JsonValue>>): Pair<List<Map<String, JsonValue>>, Int> {
        val millivolts = metrics.map { finiteNumber(it["batteryMillivolts"]) }
        val percents = metrics.map { finiteNumber(it["batteryPercent"]) }
        if (millivolts.all { it == null } && percents.all { it == null }) return metrics to 0
        val millivoltFlags = misreadFlags(millivolts, MILLIVOLT_FLOOR)
        val percentFlags = misreadFlags(percents, PERCENT_FLOOR)
        var count = 0
        val checked = metrics.mapIndexed { index, values ->
            if (!millivoltFlags[index] && !percentFlags[index]) {
                values
            } else {
                count++
                values - BATTERY_KEYS.toSet()
            }
        }
        return (if (count == 0) metrics else checked) to count
    }

    // endregion
    // region samples, segments, wakes

    /** The battery view of each sample, misreads dropped, oldest first. */
    fun samples(metrics: List<BatteryMetric>): Pair<List<BatterySample>, Int> {
        val timed = metrics.mapNotNull { metric ->
            FrameTime.parse(metric.timestamp)?.takeIf { it.isFinite() }?.let { it to metric.metrics }
        }.sortedBy { it.first }
        val (checked, misreadCount) = withoutMisreads(timed.map { it.second })
        val samples = checked.mapIndexedNotNull { index, values ->
            val percent = finiteNumber(values["batteryPercent"]) ?: return@mapIndexedNotNull null
            BatterySample(
                t = timed[index].first,
                percent = percent.coerceIn(0.0, 100.0),
                millivolts = finiteNumber(values["batteryMillivolts"]),
                onBattery = values["onBattery"].strictBool,
                uptimeSeconds = finiteNumber(values["uptimeSeconds"]),
                renders = finiteNumber(values["renders"]),
                wakeCause = values["wakeCause"].strictString,
                usbPower = values["usbPower"].strictBool,
                charging = values["charging"].strictBool,
                renderSceneMs = finiteNumber(values["renderSceneMs"]),
            )
        }
        return samples to misreadCount
    }

    private fun median(values: List<Double>): Double? {
        if (values.isEmpty()) return null
        val sorted = values.sorted()
        val middle = sorted.size shr 1
        val upper = sorted[middle]
        return if (sorted.size % 2 == 1 || middle < 1) upper else (sorted[middle - 1] + upper) / 2
    }

    /** An hour of readings: when (hours since the first), the mean charge, the index of its first sample. */
    private class FitPoint(val x: Double, val percent: Double, val from: Int)

    /** A least-squares line: its drain per hour (positive = discharging) and the sum of the squared misses. */
    private class FitLine(val drainPerHour: Double, val error: Double)

    /**
     * The samples averaged by the hour, so a busy hour (a frame being set up)
     * counts as one point and does not decide the slope.
     */
    private fun fitPoints(samples: List<BatterySample>): List<FitPoint> {
        val t0 = samples.firstOrNull()?.t ?: return emptyList()
        val points = mutableListOf<FitPoint>()
        var index = 0
        while (index < samples.size) {
            val from = index
            val hour = floor((samples[index].t - t0) / FIT_POINT_MS)
            var sumX = 0.0
            var sumPercent = 0.0
            while (index < samples.size && floor((samples[index].t - t0) / FIT_POINT_MS) == hour) {
                sumX += (samples[index].t - t0) / 3_600_000
                sumPercent += samples[index].percent
                index++
            }
            val count = index - from
            points += FitPoint(sumX / count, sumPercent / count, from)
        }
        return points
    }

    private fun fitLine(points: List<FitPoint>): FitLine {
        if (points.size < 2) return FitLine(0.0, 0.0)
        var sumX = 0.0
        var sumY = 0.0
        for (point in points) {
            sumX += point.x
            sumY += point.percent
        }
        val meanX = sumX / points.size
        val meanY = sumY / points.size
        var covariance = 0.0
        var variance = 0.0
        for (point in points) {
            val dx = point.x - meanX
            covariance += dx * (point.percent - meanY)
            variance += dx * dx
        }
        val slope = if (variance == 0.0) 0.0 else covariance / variance
        var error = 0.0
        for (point in points) {
            val miss = point.percent - meanY - slope * (point.x - meanX)
            error += miss * miss
        }
        return FitLine(-slope, error)
    }

    /** Drain of percent per hour; positive = discharging. */
    private fun fittedDrainPerHour(samples: List<BatterySample>): Double = fitLine(fitPoints(samples)).drainPerHour

    /**
     * The end of a discharge that runs at the pace the frame keeps now: where
     * two lines fit the readings far better than one (an evening of setting it
     * up, a cell's fast first points, another scene), what came before the
     * break is left out, until one line will do.
     */
    fun settledPace(segment: DischargeSegment): DischargeSegment {
        var points = fitPoints(segment.samples)
        while (true) {
            val whole = fitLine(points)
            if (whole.error <= STEADY_MISS_PERCENT * STEADY_MISS_PERCENT * points.size) break
            val end = points.last().x
            var best = 0
            var bestError = whole.error * PACE_CHANGE_ERROR_SHARE
            var split = 2
            while (split <= points.size - MIN_PACE_POINTS && end - points[split].x >= MIN_PACE_HOURS) {
                val error = fitLine(points.subList(0, split)).error + fitLine(points.subList(split, points.size)).error
                if (error < bestError) {
                    best = split
                    bestError = error
                }
                split++
            }
            if (best == 0) break
            points = points.subList(best, points.size)
        }
        val from = points.firstOrNull()?.from ?: 0
        if (from == 0) return segment
        val pace = segment(segment.samples.drop(from))
        // A charge comes in whole points: the slowest drain claimed is one
        // point over the whole stretch.
        val pointPerHour = 3_600_000 / (pace.end - pace.start)
        val drainPerHour = fitLine(points).drainPerHour
        return pace.copy(slopePerHour = if (drainPerHour > -pointPerHour) max(drainPerHour, pointPerHour) else drainPerHour)
    }

    private fun segment(samples: List<BatterySample>) = DischargeSegment(
        start = samples.first().t, end = samples.last().t, samples = samples,
        startPercent = samples.first().percent, endPercent = samples.last().percent,
        slopePerHour = fittedDrainPerHour(samples),
    )

    /**
     * The runs of on-battery discharge: a run ends on external power, at a
     * charge (a jump up too large for noise) or after a long silence.
     */
    fun dischargeSegments(samples: List<BatterySample>): List<DischargeSegment> {
        val segments = mutableListOf<DischargeSegment>()
        var current = mutableListOf<BatterySample>()
        fun flush() {
            if (current.isNotEmpty()) segments += segment(current)
            current = mutableListOf()
        }
        for (sample in samples) {
            if (sample.onBattery == false) {
                flush()
                continue
            }
            val previous = current.lastOrNull()
            if (previous != null &&
                (sample.percent - previous.percent > CHARGE_JUMP_PERCENT || sample.t - previous.t > SEGMENT_GAP_MS)
            ) {
                flush()
            }
            current += sample
        }
        flush()
        return segments
    }

    /**
     * The samples grouped into the wakes they were sent from: samples that
     * agree on when the frame booted (`t - uptime`) came from one wake.
     */
    fun wakes(samples: List<BatterySample>): List<BatteryWake> {
        val wakes = mutableListOf<BatteryWake>()
        for (sample in samples) {
            val current = wakes.lastOrNull()
            val previous = current?.samples?.lastOrNull()
            val previousUptime = previous?.uptimeSeconds
            val uptime = sample.uptimeSeconds
            if (current != null && previous != null && previousUptime != null && uptime != null) {
                val uptimeAdvance = uptime - previousUptime
                val clockAdvance = (sample.t - previous.t) / 1000
                if (uptimeAdvance >= 0 && abs(uptimeAdvance - clockAdvance) <= SAME_WAKE_TOLERANCE_SECONDS) {
                    wakes[wakes.size - 1] = current.copy(awakeSeconds = uptime, samples = current.samples + sample)
                    continue
                }
            }
            wakes += BatteryWake(sample.t - (sample.uptimeSeconds ?: 0.0) * 1000, sample.uptimeSeconds, listOf(sample))
        }
        return wakes
    }

    /** How often the frame wakes and for how long, from its recent wakes. */
    fun cadence(samples: List<BatterySample>): BatteryCadence {
        val recent = wakes(samples).takeLast(CADENCE_WINDOW_WAKES + 1)
        val starts = if (recent.size > 1) recent.map { it.startedAt } else samples.takeLast(CADENCE_WINDOW_WAKES + 1).map { it.t }
        val gaps = starts.zipWithNext { previous, current -> (current - previous) / 1000 }
            .filter { it > 0 && it < SEGMENT_GAP_MS / 1000 }
        val uptimes = recent.mapNotNull { it.awakeSeconds }.filter { it > 0 }
        return BatteryCadence(median(gaps), median(uptimes))
    }

    /** The seconds a recent wake spent making its picture; null when none said. */
    fun sceneSecondsPerWake(samples: List<BatterySample>): Double? = median(
        wakes(samples).takeLast(CADENCE_WINDOW_WAKES).mapNotNull { wake ->
            wake.samples.lastOrNull { (it.renderSceneMs ?: 0.0) > 0 }?.renderSceneMs?.takeIf { it != 0.0 }?.div(1000)
        },
    )

    /** Whether the frame's settings put it to sleep between wakes. */
    fun frameDeepSleeps(frame: Map<String, JsonValue>, onBattery: Boolean?): Boolean {
        val config = frame["device_config"].obj.orEmpty()
        val always = frame["deep_sleep"].nonNull ?: config["deepSleep"].nonNull ?: config["deep_sleep"]
        val onBatteryOnly = frame["deep_sleep_on_battery"].nonNull ?: config["deepSleepOnBattery"].nonNull
            ?: config["deep_sleep_on_battery"]
        if (always.strictBool == true) return true
        return onBatteryOnly.strictBool == true && onBattery != false
    }

    private val DEEP_SLEEP_WAKE_CAUSES = setOf("timer", "button", "deep_sleep")

    /** Whether the samples show the frame deep-sleeping, whatever its settings say. */
    fun samplesShowDeepSleep(samples: List<BatterySample>, cadence: BatteryCadence): Boolean {
        val all = wakes(samples)
        val latestWake = all.lastOrNull()
        val cause = latestWake?.samples?.firstOrNull()?.wakeCause
        if (!cause.isNullOrEmpty() && cause in DEEP_SLEEP_WAKE_CAUSES) return true
        val cycle = cadence.cycleSeconds ?: return false
        val awake = cadence.awakeSeconds ?: return false
        return all.size >= 3 && awake < cycle / 2 && (latestWake?.awakeSeconds ?: 0.0) < cycle
    }

    private const val FULL_PERCENT = 98.0

    fun powerStatus(sample: BatterySample?): BatteryPowerStatus? = when {
        sample == null -> null
        sample.charging == true -> BatteryPowerStatus.CHARGING
        sample.usbPower == true -> if (sample.percent >= FULL_PERCENT) BatteryPowerStatus.FULL else BatteryPowerStatus.USB
        sample.usbPower == null && sample.onBattery == false -> BatteryPowerStatus.PLUGGED_IN
        else -> null
    }

    /**
     * The newest reading with a charge, misreads dropped: what a frame's row
     * says of its battery where the plane sends no `last_metrics` (a
     * backend's; the SPA's frameMetricsPreviewLogic `newestMetrics`).
     */
    fun newestReading(metrics: List<BatteryMetric>): Map<String, JsonValue>? {
        // sortedBy is stable, as JavaScript's sort is.
        val sorted = metrics.sortedBy { FrameTime.parse(it.timestamp) ?: Double.NaN }
        val (checked, _) = withoutMisreads(sorted.map { it.metrics })
        return checked.lastOrNull { jsNumber(it["batteryPercent"]).isFinite() }
    }

    /** The charge of [newestReading], held to 0 to 100 and rounded as `Math.round`. */
    fun percent(reading: Map<String, JsonValue>?): Int? {
        val value = jsNumber(reading?.get("batteryPercent") ?: return null)
        return if (value.isFinite()) jsRound(value).coerceIn(0.0, 100.0).toInt() else null
    }

    // endregion
    // region the forecast

    /**
     * The drain per hour at [cycleSeconds], from the rate observed at
     * [observedCycleSeconds] with [awakeSeconds] awake per wake.
     */
    fun scaledDrainPerHour(
        observedDrainPerHour: Double,
        observedCycleSeconds: Double,
        awakeSeconds: Double,
        cycleSeconds: Double,
        deepSleep: Boolean,
        nextAwakeSeconds: Double = awakeSeconds,
    ): Double {
        if (!deepSleep || observedCycleSeconds <= 0 || cycleSeconds <= 0) return observedDrainPerHour
        val awake = min(1.0, awakeSeconds / observedCycleSeconds)
        val k = observedDrainPerHour / (awake + (1 - awake) * SLEEP_RATIO)
        val nextAwake = min(1.0, nextAwakeSeconds / cycleSeconds)
        return k * (nextAwake + (1 - nextAwake) * SLEEP_RATIO)
    }

    /** The forecast at a wake cadence, or null without a fit. */
    fun forecast(analysis: BatteryAnalysis, cycleSeconds: Double, now: Double, awakeSeconds: Double? = null): BatteryForecastResult? {
        val latest = analysis.latest ?: return null
        if (analysis.segment == null) return null
        val drainPerDay = analysis.drainPerDay ?: return null
        if (drainPerDay <= 0) return null
        val observedCycle = analysis.cadence.cycleSeconds ?: cycleSeconds
        val observedAwake = analysis.cadence.awakeSeconds ?: DEFAULT_AWAKE_SECONDS
        val drainPerHour = scaledDrainPerHour(
            drainPerDay / 24, observedCycle, observedAwake, cycleSeconds, analysis.deepSleep, awakeSeconds ?: observedAwake,
        )
        if (drainPerHour <= 0) return null
        val elapsedHours = max(0.0, (now - latest.t) / 3_600_000)
        val hoursRemaining = max(0.0, latest.percent / drainPerHour - elapsedHours)
        return BatteryForecastResult(cycleSeconds, drainPerHour * 24, hoursRemaining, now + hoursRemaining * 3_600_000)
    }

    /**
     * How long the battery would last at [cycleSeconds] if the frame's plane
     * drew its pictures (docs/server-rendering.md "Battery").
     */
    fun serverRenderForecast(analysis: BatteryAnalysis, cycleSeconds: Double, now: Double): ServerRenderForecast? {
        if (!analysis.deepSleep) return null
        val sceneSeconds = analysis.sceneSeconds ?: return null
        if (sceneSeconds <= SERVER_PULL_SECONDS) return null
        val awakeSeconds = analysis.cadence.awakeSeconds ?: DEFAULT_AWAKE_SECONDS
        if (sceneSeconds >= awakeSeconds) return null
        val serverAwakeSeconds = awakeSeconds - sceneSeconds + SERVER_PULL_SECONDS
        val current = forecast(analysis, cycleSeconds, now) ?: return null
        val server = forecast(analysis, cycleSeconds, now, serverAwakeSeconds) ?: return null
        if (current.hoursRemaining <= 0) return null
        return ServerRenderForecast(
            awakeSeconds, serverAwakeSeconds, sceneSeconds, current, server, server.hoursRemaining / current.hoursRemaining - 1,
        )
    }

    /** Everything the battery sheet shows, from the metrics history and the frame. */
    fun analyze(metrics: List<BatteryMetric>, frame: Map<String, JsonValue>): BatteryAnalysis {
        val (samples, misreadCount) = samples(metrics)
        val latest = samples.lastOrNull()
        val cadence = cadence(samples)
        val deepSleep = samplesShowDeepSleep(samples, cadence) || frameDeepSleeps(frame, latest?.onBattery)
        val base = BatteryAnalysis(
            latest = latest, samples = samples, misreadCount = misreadCount, cadence = cadence,
            sceneSeconds = sceneSecondsPerWake(samples), deepSleep = deepSleep,
        )
        if (latest == null) return base.copy(reason = BatteryNoForecastReason.NO_SAMPLES)
        if (latest.onBattery == false) return base.copy(reason = BatteryNoForecastReason.PLUGGED_IN)
        val segment = dischargeSegments(samples).lastOrNull()
        if (segment == null || segment.samples.last() != latest) return base.copy(reason = BatteryNoForecastReason.TOO_FEW_SAMPLES)
        val hours = (segment.end - segment.start) / 3_600_000
        if (segment.samples.size < MIN_FIT_SAMPLES || hours < MIN_FIT_HOURS) {
            return base.copy(segment = segment, reason = BatteryNoForecastReason.TOO_FEW_SAMPLES)
        }
        val pace = settledPace(segment)
        val settled = base.copy(
            segment = segment, pace = pace,
            // The drain is scaled from this cadence, so both come from the same wakes.
            cadence = if (pace.start > segment.start) cadence(pace.samples) else cadence,
        )
        val drainPerDay = pace.slopePerHour * 24
        if (drainPerDay <= 0) return settled.copy(reason = BatteryNoForecastReason.NO_DRAIN)
        val good = (pace.end - pace.start) / 3_600_000 >= GOOD_FIT_HOURS && pace.samples.size >= GOOD_FIT_SAMPLES
        return settled.copy(
            drainPerDay = drainPerDay, confidence = if (good) BatteryConfidence.GOOD else BatteryConfidence.ROUGH,
        )
    }

    /** The slider's cadence steps, with the observed one spliced in. */
    fun cycleOptions(observed: Double?): List<Double> {
        val options = FORECAST_CYCLE_OPTIONS.toMutableSet()
        if (observed != null && observed >= 30) options += jsRound(observed / 30) * 30
        return options.sorted()
    }

    /** The option nearest to a cadence (the slider's starting stop). */
    fun nearestCycleOption(options: List<Double>, cycleSeconds: Double?): Double {
        val first = options.firstOrNull() ?: return 900.0
        if (cycleSeconds == null) return if (900.0 in options) 900.0 else first
        var best = first
        for (option in options) {
            if (abs(ln(option / cycleSeconds)) < abs(ln(best / cycleSeconds))) best = option
        }
        return best
    }

    // endregion
    // region what the owner set

    // frontend/src/utils/presetSleep.ts (test_esp32_animation.py keeps that list and the firmware's alike).
    private val PRESET_WAKE_CHECK_SECONDS = mapOf(
        "seeed_reterminal_sticky" to 900.0,
        "seeed_reterminal_e1003" to 900.0,
        "seeed_reterminal_e1004" to 900.0,
        "picpak" to 900.0,
    )

    /**
     * How often a sleeping frame checks in for commands and how often the
     * scene showing re-renders. [scenes] and [activeSceneId] stand in for the
     * frame's own when given (the app loads them apart).
     */
    fun wakeSettings(frame: Map<String, JsonValue>, scenes: List<JsonValue>? = null, activeSceneId: String? = null): FrameWakeSettings {
        val config = frame["device_config"].obj.orEmpty()
        val own = frame["wake_check_seconds"].nonNull
        val checkIn: Double? = if (own != null) {
            jsNumber(own)
        } else {
            val value = jsNumber(config["wakeCheckSeconds"].nonNull ?: config["wake_check_seconds"])
            if (value.isFinite()) value else frame["hardware"]["hardwarePreset"].strictString?.let { PRESET_WAKE_CHECK_SECONDS[it] }
        }
        val active = activeSceneId ?: frame["active_scene_id"].strictString
        val list = scenes ?: frame["scenes"].items
        val scene = active?.takeIf { it.isNotEmpty() }?.let { id -> list.firstOrNull { SceneIds.same(it["id"].strictString, id) } }
        val render = scene?.let { SceneForm.sceneRefreshSeconds(it) } ?: 0.0
        return FrameWakeSettings(checkIn?.takeIf { it > 0 }, render.takeIf { it > 0 })
    }

    // endregion
    // region words (the SPA's, pinned by the corpus)

    /** "15 min", "1 h 30 min", "2 days". */
    fun formatCycle(seconds: Double): String {
        val minutes = jsRound(seconds / 60).toLong()
        if (minutes < 1) return "${jsRound(seconds).toLong()} s"
        if (minutes < 60) return "$minutes min"
        val hours = minutes / 60
        val rest = minutes % 60
        if (hours < 24) return if (rest > 0) "$hours h $rest min" else "$hours h"
        val days = hours / 24
        val restHours = hours % 24
        return if (restHours > 0) "$days d $restHours h" else "$days day${if (days == 1L) "" else "s"}"
    }

    /** "about 18 days", "about 5 hours", "over a year". */
    fun formatRemaining(hours: Double): String {
        if (hours >= MAX_FORECAST_HOURS) return "over a year"
        if (hours < 1) return "under an hour"
        if (hours < 48) {
            val rounded = jsRound(hours).toLong()
            return "about $rounded hour${if (rounded == 1L) "" else "s"}"
        }
        val days = hours / 24
        if (days < 14) return "about ${jsNumberText(jsRound(days * 2) / 2)} days"
        if (days < 90) return "about ${jsRound(days).toLong()} days"
        val months = jsRound(days / 30).toLong()
        return "about $months month${if (months == 1L) "" else "s"}"
    }

    /** "4.2% / day", "12% / day", "0.35% / day". */
    fun formatDrain(perDay: Double): String = when {
        perDay >= 10 -> "${jsNumberText(jsRound(perDay))}% / day"
        perDay >= 1 -> "${jsToFixed(perDay, 1)}% / day"
        else -> "${jsToFixed(perDay, 2)}% / day"
    }

    /**
     * The word beside the charge: the power source when it is not the cell,
     * else how the charge stands ("Full" only ever from a charger).
     */
    fun statusWord(status: BatteryPowerStatus?, tone: BatteryTone): String = when (status) {
        BatteryPowerStatus.CHARGING -> "Charging"
        BatteryPowerStatus.USB -> "On USB"
        BatteryPowerStatus.FULL -> "Full"
        BatteryPowerStatus.PLUGGED_IN -> "Plugged in"
        null -> when (tone) {
            BatteryTone.FULL, BatteryTone.OK -> "Good"
            BatteryTone.LOW -> "Getting low"
            BatteryTone.CRITICAL -> "Charge soon"
        }
    }

    /** Why there is no forecast, in words. */
    fun reasonText(reason: BatteryNoForecastReason?, loading: Boolean): String = when {
        loading -> "Loading the battery history…"
        reason == BatteryNoForecastReason.PLUGGED_IN -> "On external power — nothing to forecast while it charges."
        reason == BatteryNoForecastReason.NO_SAMPLES -> "No battery readings yet."
        reason == BatteryNoForecastReason.NO_DRAIN -> "No drain measured yet since the last charge — check back in a few hours."
        else -> "Too few readings since the last charge to forecast — check back in a few hours."
    }

    /** What a forecast stands on. */
    fun basis(analysis: BatteryAnalysis): String {
        val segment = analysis.segment
        val stretch = analysis.pace ?: segment
        val good = analysis.confidence == BatteryConfidence.GOOD
        val readings = stretch?.samples?.size ?: 0
        val span = formatCycle((stretch?.let { it.end - it.start } ?: 0.0) / 1000)
        if (stretch != null && segment != null && stretch.start > segment.start) {
            return "${if (good) "Based" else "Rough: based"} on the last $span ($readings readings), since the pace changed."
        }
        return if (good) {
            "Based on $readings readings since the last charge."
        } else {
            "Rough: only $span of readings since the last charge."
        }
    }

    /** "3.95 V": a reading's voltage. */
    fun voltsText(millivolts: Double): String = "${jsToFixed(millivolts / 1000, 2)} V"

    /** "×1.8", "×12": how many times longer the slider's pick lasts. */
    fun ratioText(ratio: Double): String = "×" + if (ratio >= 10) jsNumberText(jsRound(ratio)) else jsToFixed(ratio, 1)

    /** "12 days", "5 hours": a forecast's length without the "about". */
    fun formatExtra(hours: Double): String = formatRemaining(hours).removePrefix("about ")

    /** What rendering on the server would change, in the SPA's words. */
    fun serverRenderText(offer: ServerRenderForecast, serverName: String, cloud: Boolean): String =
        "The scene takes about ${jsNumberText(jsRound(offer.sceneSeconds))} s of every wake on the frame. " +
            "If $serverName drew the picture, the frame would only download it: about " +
            "${jsNumberText(jsRound(offer.serverAwakeSeconds))} s awake per wake instead of " +
            "${jsNumberText(jsRound(offer.awakeSeconds))} s." +
            if (cloud) " It counts as one of your plan's cloud-rendered frames." else ""

    // endregion
    // region JavaScript's arithmetic and number text

    /** `Math.round`: halves go up. */
    internal fun jsRound(value: Double): Double {
        val down = floor(value)
        return if (value - down >= 0.5) down + 1 else down
    }

    /** A number as JavaScript writes it (whole numbers without a point). */
    fun jsNumberText(value: Double): String =
        if (value == floor(value) && abs(value) < 1e15) value.toLong().toString() else value.toString()

    /** `Number.prototype.toFixed`: the exact binary value, rounded half up. */
    internal fun jsToFixed(value: Double, digits: Int): String =
        BigDecimal(value).setScale(digits, RoundingMode.HALF_UP).toPlainString()

    /** `Number(value)`: null is undefined (NaN). */
    internal fun jsNumber(value: JsonValue?): Double = when (value) {
        null -> Double.NaN
        is JsonValue.Null -> 0.0
        is JsonValue.Bool -> if (value.value) 1.0 else 0.0
        is JsonValue.Num -> value.value
        is JsonValue.Str -> value.value.trim().let { if (it.isEmpty()) 0.0 else it.toDecimalOrNull() ?: Double.NaN }
        is JsonValue.Arr -> if (value.values.isEmpty()) 0.0 else Double.NaN
        is JsonValue.Obj -> Double.NaN
    }

    // endregion
    // region the chart

    /** At most this many history points are drawn. */
    const val MAX_CHART_POINTS = 300

    /** The history thinned to at most [MAX_CHART_POINTS], the newest kept. */
    fun chartPoints(samples: List<BatterySample>): List<BatterySample> {
        if (samples.size <= MAX_CHART_POINTS) return samples
        val step = samples.size.toDouble() / MAX_CHART_POINTS
        return List(MAX_CHART_POINTS) { samples[floor(it * step).toInt()] } + samples.last()
    }

    /**
     * The chart's time axis: the history (a day at least) to a day past the
     * further forecast, never more than 90 days ahead.
     */
    fun chartWindow(analysis: BatteryAnalysis, forecasts: List<BatteryForecastResult?>, now: Double): Pair<Double, Double> {
        val dayMs = 24.0 * 3_600_000
        val start = min(analysis.samples.firstOrNull()?.t ?: now, now - dayMs)
        val ends = forecasts.filterNotNull().map { min(it.emptyAt, now + 90 * dayMs) }
        return start to max(now + dayMs, ends.maxOrNull() ?: Double.NEGATIVE_INFINITY)
    }

    /**
     * A forecast's dashed line: from the newest reading down to empty, or to
     * where the axis ends.
     */
    fun forecastLine(forecast: BatteryForecastResult?, latest: BatterySample?, end: Double): Pair<BatteryPoint, BatteryPoint>? {
        if (forecast == null || latest == null) return null
        val endT = min(forecast.emptyAt, end)
        val endP = if (endT >= forecast.emptyAt) 0.0 else latest.percent * (1 - (endT - latest.t) / (forecast.emptyAt - latest.t))
        return BatteryPoint(latest.t, latest.percent) to BatteryPoint(endT, max(0.0, endP))
    }

    // endregion
}

/**
 * Whether the frame renders its own scenes now and could hand them to its
 * plane: an ESP32 with a runtime, set to render locally. The gate of the
 * battery sheet's "Render on the server" (the SPA's frameCouldRenderOnServer;
 * docs/render-on-server-fixtures.json).
 */
fun RenderOnServer.couldRenderOnServer(frame: Map<String, JsonValue>, plane: PlaneKind): Boolean = when (plane) {
    PlaneKind.CLOUD -> {
        val hardware = frame["hardware"]
        val platform = hardware["platform"].strictString.orEmpty().lowercase()
        platform.startsWith("esp32") && canRenderItself(hardware) &&
            cloudMode(frame["render_mode"], hardware) == RenderMode.LOCAL
    }
    PlaneKind.BACKEND -> {
        val platform = (frame["embedded"]["platform"].nonNull.strictString ?: "esp32-s3").lowercase()
        frame["mode"].strictString == "embedded" && platform.startsWith("esp32") && !isThinBackendPlatform(platform) &&
            backendMode(frame["device_config"], frame["embedded"]) == RenderMode.LOCAL
    }
}
