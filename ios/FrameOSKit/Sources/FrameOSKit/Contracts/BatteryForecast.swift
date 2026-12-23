import Foundation

/// What a frame's battery has been doing and how long it will last: the
/// model behind the battery sheet, a port of the SPA's battery popover
/// (frontend/src/utils/batteryForecast.ts, utils/batteryMisreads.ts and the
/// tone of components/BatteryIndicator.tsx), its words included. All three
/// replay docs/battery-fixtures.json (BatteryFixtureTests here), so a rule
/// changed there and not here turns a test red. The model in one line: the
/// drain is fitted to the readings since the last charge, and a deep-sleeping
/// frame's drain scales with how much of each cycle it spends awake.
/// Times are milliseconds since the epoch, as in the SPA.
public enum BatteryTone: String, Sendable, CaseIterable {
    case full, ok, low, critical

    /// Green down to 50, amber to 20, red below.
    public init(percent: Double) {
        if percent >= 80 { self = .full } else if percent >= 50 { self = .ok } else if percent >= 20 { self = .low } else { self = .critical }
    }
}

/// What the newest reading says of the power source: nil is the cell.
public enum BatteryPowerStatus: String, Sendable, CaseIterable {
    case charging, usb, full
    case pluggedIn = "plugged-in"
}

public enum BatteryConfidence: String, Sendable {
    case none, rough, good
}

/// Why there is no forecast.
public enum BatteryNoForecastReason: String, Sendable {
    case noSamples = "no-samples"
    case pluggedIn = "plugged-in"
    case tooFewSamples = "too-few-samples"
    case noDrain = "no-drain"
}

public struct BatterySample: Equatable, Sendable {
    public var t: Double
    public var percent: Double
    public var millivolts: Double?
    public var onBattery: Bool?
    public var uptimeSeconds: Double?
    public var renders: Double?
    public var wakeCause: String?
    public var usbPower: Bool?
    public var charging: Bool?
    /// How long the last pass took to make its picture, in ms.
    public var renderSceneMs: Double?
}

public struct DischargeSegment: Equatable, Sendable {
    public var start: Double
    public var end: Double
    public var samples: [BatterySample]
    public var startPercent: Double
    public var endPercent: Double
    /// Percentage points per hour; positive means discharging.
    public var slopePerHour: Double
}

public struct BatteryCadence: Equatable, Sendable {
    public var cycleSeconds: Double?
    public var awakeSeconds: Double?
}

public struct BatteryWake: Equatable, Sendable {
    public var startedAt: Double
    public var awakeSeconds: Double?
    public var samples: [BatterySample]
}

public struct BatteryForecastResult: Equatable, Sendable {
    public var cycleSeconds: Double
    /// Percentage points per day at this cadence.
    public var drainPerDay: Double
    public var hoursRemaining: Double
    /// When the cell reaches 0% at this cadence.
    public var emptyAt: Double
}

public struct BatteryAnalysis: Equatable, Sendable {
    public var latest: BatterySample?
    /// Every usable sample, oldest first (misreads removed).
    public var samples: [BatterySample]
    public var misreadCount: Int
    /// The discharge the frame is in now: since its last charge.
    public var segment: DischargeSegment?
    /// The end of `segment` the drain is fitted to: all of it, unless the pace changed on the way.
    public var pace: DischargeSegment?
    /// How often it wakes and for how long, over the same stretch as the drain.
    public var cadence: BatteryCadence
    public var sceneSeconds: Double?
    public var deepSleep: Bool
    public var drainPerDay: Double?
    public var confidence: BatteryConfidence
    public var reason: BatteryNoForecastReason?
}

public struct ServerRenderForecast: Equatable, Sendable {
    public var awakeSeconds: Double
    public var serverAwakeSeconds: Double
    public var sceneSeconds: Double
    public var current: BatteryForecastResult
    public var server: BatteryForecastResult
    /// How much longer it would last: server / current - 1.
    public var gain: Double
}

public struct FrameWakeSettings: Equatable, Sendable {
    /// Seconds between the wakes that only fetch commands; nil when off.
    public var checkInSeconds: Double?
    /// The scene showing's seconds between renders; nil when not known.
    public var renderSeconds: Double?
}

/// One metrics sample as the planes send it: its time and its values.
public struct BatteryMetric: Sendable {
    public var timestamp: String
    public var metrics: [String: JSONValue]
    public init(timestamp: String, metrics: [String: JSONValue]) {
        self.timestamp = timestamp
        self.metrics = metrics
    }
}

public enum BatteryModel {
    /// Deep-sleep draw as a fraction of the awake draw.
    public static let sleepRatio = 1.0 / 200
    static let chargeJumpPercent = 3.0
    static let segmentGapMs = 48.0 * 60 * 60 * 1000
    /// How many recent wakes the cadence is read from.
    public static let cadenceWindowWakes = 12
    static let sameWakeToleranceSeconds = 10.0
    static let minFitSamples = 6
    static let minFitHours = 3.0
    // A change of pace: settledPace, and the SPA file for why each is what it is.
    static let fitPointMs = 3_600_000.0
    static let minPaceHours = 24.0
    static let minPacePoints = 4
    static let steadyMissPercent = 1.0
    static let paceChangeErrorShare = 0.25
    static let goodFitHours = 24.0
    static let goodFitSamples = 24
    public static let maxForecastHours = 24.0 * 365
    static let defaultAwakeSeconds = 60.0
    /// What a wake spends getting a picture its plane already drew.
    public static let serverPullSeconds = 3.0
    /// Rendering on the server is offered when the battery would last this much longer.
    public static let serverRenderMinGain = 0.1
    public static let forecastCycleOptions: [Double] = [
        60, 120, 300, 600, 900, 1200, 1800, 2700, 3600, 7200, 10800, 14400, 21600, 43200, 86400,
    ]
    /// The history the sheet reads (the SPA's frameBatteryLogic): two weeks, at most 1000 samples.
    public static let historyWindowMs = 14.0 * 24 * 60 * 60 * 1000
    public static let historyLimit = 1000

    // MARK: misreads (utils/batteryMisreads.ts)

    static let misreadNeighbours = 4
    static let misreadMinNeighbours = 3
    static let madScale = 1.4826
    static let madMultiplier = 4.0
    public static let millivoltFloor = 200.0
    public static let percentFloor = 20.0
    static let batteryKeys = ["batteryPercent", "batteryMillivolts", "onBattery"]

    private static func sortedMedian(_ sorted: [Double]) -> Double {
        let middle = sorted.count >> 1
        let upper = sorted.indices.contains(middle) ? sorted[middle] : 0
        let lower = sorted.indices.contains(middle - 1) ? sorted[middle - 1] : upper
        return sorted.count % 2 == 1 ? upper : (lower + upper) / 2
    }

    /// For each value, whether it sits implausibly far below its neighbours
    /// (a one-sided Hampel filter). nil carries no reading.
    public static func misreadFlags(_ values: [Double?], floor: Double) -> [Bool] {
        values.indices.map { index in
            guard let value = values[index] else { return false }
            var neighbours: [Double] = []
            let low = max(0, index - misreadNeighbours)
            let high = min(values.count - 1, index + misreadNeighbours)
            if low <= high {
                for i in low...high where i != index {
                    if let neighbour = values[i] { neighbours.append(neighbour) }
                }
            }
            if neighbours.count < misreadMinNeighbours { return false }
            let reference = sortedMedian(neighbours.sorted())
            let mad = sortedMedian(neighbours.map { abs($0 - reference) }.sorted())
            return reference - value > max(floor, madMultiplier * madScale * mad)
        }
    }

    private static func finiteNumber(_ value: JSONValue?) -> Double? {
        guard case .number(let number)? = value, number.isFinite else { return nil }
        return number
    }

    /// The samples with every battery reading its neighbours contradict
    /// stripped of its battery keys. `metrics` in time order.
    public static func withoutMisreads(_ metrics: [[String: JSONValue]]) -> (metrics: [[String: JSONValue]], misreadCount: Int) {
        let millivolts = metrics.map { finiteNumber($0["batteryMillivolts"]) }
        let percents = metrics.map { finiteNumber($0["batteryPercent"]) }
        if !millivolts.contains(where: { $0 != nil }) && !percents.contains(where: { $0 != nil }) {
            return (metrics, 0)
        }
        let millivoltFlags = misreadFlags(millivolts, floor: millivoltFloor)
        let percentFlags = misreadFlags(percents, floor: percentFloor)
        var count = 0
        let checked = metrics.indices.map { index -> [String: JSONValue] in
            guard millivoltFlags[index] || percentFlags[index] else { return metrics[index] }
            count += 1
            var cleaned = metrics[index]
            for key in batteryKeys { cleaned.removeValue(forKey: key) }
            return cleaned
        }
        return (count == 0 ? metrics : checked, count)
    }

    // MARK: samples, segments, wakes

    /// The battery view of each sample, misreads dropped, oldest first.
    public static func samples(_ metrics: [BatteryMetric]) -> (samples: [BatterySample], misreadCount: Int) {
        // A stable sort by time, as the SPA's.
        let timed = metrics.enumerated().compactMap { index, metric -> (Int, Double, [String: JSONValue])? in
            guard let t = FrameTime.parse(metric.timestamp), t.isFinite else { return nil }
            return (index, t, metric.metrics)
        }.sorted { $0.1 != $1.1 ? $0.1 < $1.1 : $0.0 < $1.0 }
        let (checked, misreadCount) = withoutMisreads(timed.map(\.2))
        var samples: [BatterySample] = []
        for (index, values) in checked.enumerated() {
            guard let percent = finiteNumber(values["batteryPercent"]) else { continue }
            func bool(_ key: String) -> Bool? {
                if case .bool(let value)? = values[key] { return value }
                return nil
            }
            samples.append(BatterySample(
                t: timed[index].1,
                percent: max(0, min(100, percent)),
                millivolts: finiteNumber(values["batteryMillivolts"]),
                onBattery: bool("onBattery"),
                uptimeSeconds: finiteNumber(values["uptimeSeconds"]),
                renders: finiteNumber(values["renders"]),
                wakeCause: values["wakeCause"]?.stringValueIfString,
                usbPower: bool("usbPower"),
                charging: bool("charging"),
                renderSceneMs: finiteNumber(values["renderSceneMs"])
            ))
        }
        return (samples, misreadCount)
    }

    static func median(_ values: [Double]) -> Double? {
        if values.isEmpty { return nil }
        let sorted = values.sorted()
        let middle = sorted.count >> 1
        let upper = sorted[middle]
        guard sorted.count % 2 == 0, middle >= 1 else { return upper }
        return (sorted[middle - 1] + upper) / 2
    }

    /// An hour of readings: when (hours since the first), the mean charge and
    /// the index of its first sample.
    struct FitPoint {
        var x: Double
        var percent: Double
        var from: Int
    }

    /// The samples averaged by the hour, so a busy hour (a frame being set up)
    /// counts as one point and does not decide the slope.
    static func fitPoints(_ samples: [BatterySample]) -> [FitPoint] {
        guard let t0 = samples.first?.t else { return [] }
        var points: [FitPoint] = []
        var index = 0
        while index < samples.count {
            let from = index
            let hour = ((samples[index].t - t0) / fitPointMs).rounded(.down)
            var sumX = 0.0
            var sumPercent = 0.0
            while index < samples.count, ((samples[index].t - t0) / fitPointMs).rounded(.down) == hour {
                sumX += (samples[index].t - t0) / 3_600_000
                sumPercent += samples[index].percent
                index += 1
            }
            let count = Double(index - from)
            points.append(FitPoint(x: sumX / count, percent: sumPercent / count, from: from))
        }
        return points
    }

    /// The least-squares line through the points: its drain per hour
    /// (positive = discharging) and the sum of the squared misses.
    static func fitLine(_ points: ArraySlice<FitPoint>) -> (drainPerHour: Double, error: Double) {
        if points.count < 2 { return (0, 0) }
        var sumX = 0.0
        var sumY = 0.0
        for point in points {
            sumX += point.x
            sumY += point.percent
        }
        let meanX = sumX / Double(points.count)
        let meanY = sumY / Double(points.count)
        var covariance = 0.0
        var variance = 0.0
        for point in points {
            let dx = point.x - meanX
            covariance += dx * (point.percent - meanY)
            variance += dx * dx
        }
        let slope = variance == 0 ? 0 : covariance / variance
        var error = 0.0
        for point in points {
            let miss = point.percent - meanY - slope * (point.x - meanX)
            error += miss * miss
        }
        return (-slope, error)
    }

    /// Drain of percent per hour; positive = discharging.
    static func fittedDrainPerHour(_ samples: [BatterySample]) -> Double {
        fitLine(fitPoints(samples)[...]).drainPerHour
    }

    /// The end of a discharge that runs at the pace the frame keeps now: where
    /// two lines fit the readings far better than one (an evening of setting
    /// it up, a cell's fast first points, another scene), what came before the
    /// break is left out, until one line will do.
    public static func settledPace(_ segment: DischargeSegment) -> DischargeSegment {
        var points = fitPoints(segment.samples)[...]
        while true {
            let whole = fitLine(points)
            if whole.error <= steadyMissPercent * steadyMissPercent * Double(points.count) { break }
            let end = points.last?.x ?? 0
            var best: Int?
            var bestError = whole.error * paceChangeErrorShare
            var split = points.startIndex + 2
            while split <= points.endIndex - minPacePoints, end - points[split].x >= minPaceHours {
                let error = fitLine(points[..<split]).error + fitLine(points[split...]).error
                if error < bestError {
                    best = split
                    bestError = error
                }
                split += 1
            }
            guard let best else { break }
            points = points[best...]
        }
        guard let from = points.first?.from, from > 0 else { return segment }
        var pace = self.segment(Array(segment.samples[from...]))
        // A charge comes in whole points: the slowest drain claimed is one
        // point over the whole stretch.
        let pointPerHour = 3_600_000 / (pace.end - pace.start)
        let drainPerHour = fitLine(points).drainPerHour
        pace.slopePerHour = drainPerHour > -pointPerHour ? max(drainPerHour, pointPerHour) : drainPerHour
        return pace
    }

    static func segment(_ samples: [BatterySample]) -> DischargeSegment {
        DischargeSegment(
            start: samples[0].t, end: samples[samples.count - 1].t, samples: samples,
            startPercent: samples[0].percent, endPercent: samples[samples.count - 1].percent,
            slopePerHour: fittedDrainPerHour(samples)
        )
    }

    /// The runs of on-battery discharge: a run ends on external power, at a
    /// charge (a jump up too large for noise) or after a long silence.
    public static func dischargeSegments(_ samples: [BatterySample]) -> [DischargeSegment] {
        var segments: [DischargeSegment] = []
        var current: [BatterySample] = []
        func flush() {
            if !current.isEmpty { segments.append(segment(current)) }
            current = []
        }
        for sample in samples {
            if sample.onBattery == false {
                flush()
                continue
            }
            if let previous = current.last,
               sample.percent - previous.percent > chargeJumpPercent || sample.t - previous.t > segmentGapMs {
                flush()
            }
            current.append(sample)
        }
        flush()
        return segments
    }

    /// The samples grouped into the wakes they were sent from: samples that
    /// agree on when the frame booted (`t - uptime`) came from one wake.
    public static func wakes(_ samples: [BatterySample]) -> [BatteryWake] {
        var wakes: [BatteryWake] = []
        for sample in samples {
            if let previous = wakes.last?.samples.last,
               let previousUptime = previous.uptimeSeconds, let uptime = sample.uptimeSeconds {
                let uptimeAdvance = uptime - previousUptime
                let clockAdvance = (sample.t - previous.t) / 1000
                if uptimeAdvance >= 0 && abs(uptimeAdvance - clockAdvance) <= sameWakeToleranceSeconds {
                    wakes[wakes.count - 1].samples.append(sample)
                    wakes[wakes.count - 1].awakeSeconds = uptime
                    continue
                }
            }
            wakes.append(BatteryWake(startedAt: sample.t - (sample.uptimeSeconds ?? 0) * 1000,
                                     awakeSeconds: sample.uptimeSeconds, samples: [sample]))
        }
        return wakes
    }

    /// How often the frame wakes and for how long, from its recent wakes.
    public static func cadence(_ samples: [BatterySample]) -> BatteryCadence {
        let recent = Array(wakes(samples).suffix(cadenceWindowWakes + 1))
        let starts = recent.count > 1
            ? recent.map(\.startedAt)
            : samples.suffix(cadenceWindowWakes + 1).map(\.t)
        var gaps: [Double] = []
        if starts.count > 1 {
            for i in 1..<starts.count {
                let gap = (starts[i] - starts[i - 1]) / 1000
                if gap > 0 && gap < segmentGapMs / 1000 { gaps.append(gap) }
            }
        }
        let uptimes = recent.compactMap(\.awakeSeconds).filter { $0 > 0 }
        return BatteryCadence(cycleSeconds: median(gaps), awakeSeconds: median(uptimes))
    }

    /// The seconds a recent wake spent making its picture; nil when none said.
    public static func sceneSecondsPerWake(_ samples: [BatterySample]) -> Double? {
        var values: [Double] = []
        for wake in wakes(samples).suffix(cadenceWindowWakes) {
            if let ms = wake.samples.last(where: { ($0.renderSceneMs ?? 0) > 0 })?.renderSceneMs, ms != 0 {
                values.append(ms / 1000)
            }
        }
        return median(values)
    }

    /// Whether the frame's settings put it to sleep between wakes.
    public static func frameDeepSleeps(_ frame: [String: JSONValue], onBattery: Bool?) -> Bool {
        let config = frame["device_config"]?.objectValue ?? [:]
        let always = frame["deep_sleep"].nonNull ?? config["deepSleep"].nonNull ?? config["deep_sleep"]
        let onBatteryOnly = frame["deep_sleep_on_battery"].nonNull ?? config["deepSleepOnBattery"].nonNull
            ?? config["deep_sleep_on_battery"]
        if always == .bool(true) { return true }
        return onBatteryOnly == .bool(true) && onBattery != false
    }

    static let deepSleepWakeCauses: Set<String> = ["timer", "button", "deep_sleep"]

    /// Whether the samples show the frame deep-sleeping, whatever its settings say.
    public static func samplesShowDeepSleep(_ samples: [BatterySample], _ cadence: BatteryCadence) -> Bool {
        let all = wakes(samples)
        let latestWake = all.last
        if let cause = latestWake?.samples.first?.wakeCause, !cause.isEmpty, deepSleepWakeCauses.contains(cause) {
            return true
        }
        guard all.count >= 3, let cycle = cadence.cycleSeconds, let awake = cadence.awakeSeconds else { return false }
        return awake < cycle / 2 && (latestWake?.awakeSeconds ?? 0) < cycle
    }

    static let fullPercent = 98.0

    public static func powerStatus(_ sample: BatterySample?) -> BatteryPowerStatus? {
        guard let sample else { return nil }
        if sample.charging == true { return .charging }
        if sample.usbPower == true { return sample.percent >= fullPercent ? .full : .usb }
        if sample.usbPower == nil && sample.onBattery == false { return .pluggedIn }
        return nil
    }

    /// The newest reading with a charge, misreads dropped: what a frame's
    /// row says of its battery where the plane sends no `last_metrics` (a
    /// backend's; the SPA's frameMetricsPreviewLogic `newestMetrics`).
    public static func newestReading(_ metrics: [BatteryMetric]) -> [String: JSONValue]? {
        let timed = metrics.enumerated().map { (offset: $0.offset, t: FrameTime.parse($0.element.timestamp) ?? .nan, metric: $0.element) }
        // Date.parse's NaN sorts as JavaScript's comparator leaves it: in place.
        let sorted = timed.sorted { a, b in
            if a.t.isNaN || b.t.isNaN || a.t == b.t { return a.offset < b.offset }
            return a.t < b.t
        }
        let checked = withoutMisreads(sorted.map(\.metric.metrics)).metrics
        return checked.last { jsNumber($0["batteryPercent"]).isFinite }
    }

    /// The charge of `newestReading`, held to 0 to 100 and rounded as `Math.round`.
    public static func percent(of reading: [String: JSONValue]?) -> Int? {
        guard let reading else { return nil }
        let value = jsNumber(reading["batteryPercent"])
        guard value.isFinite else { return nil }
        return Int(max(0, min(100, jsRound(value))))
    }

    // MARK: the forecast

    /// The drain per hour at `cycleSeconds`, from the rate observed at
    /// `observedCycleSeconds` with `awakeSeconds` awake per wake.
    public static func scaledDrainPerHour(_ observedDrainPerHour: Double, observedCycleSeconds: Double,
                                          awakeSeconds: Double, cycleSeconds: Double, deepSleep: Bool,
                                          nextAwakeSeconds: Double? = nil) -> Double {
        if !deepSleep || observedCycleSeconds <= 0 || cycleSeconds <= 0 { return observedDrainPerHour }
        let awake = min(1, awakeSeconds / observedCycleSeconds)
        let k = observedDrainPerHour / (awake + (1 - awake) * sleepRatio)
        let nextAwake = min(1, (nextAwakeSeconds ?? awakeSeconds) / cycleSeconds)
        return k * (nextAwake + (1 - nextAwake) * sleepRatio)
    }

    /// The forecast at a wake cadence, or nil without a fit.
    public static func forecast(_ analysis: BatteryAnalysis, cycleSeconds: Double, now: Double,
                                awakeSeconds nextAwakeSeconds: Double? = nil) -> BatteryForecastResult? {
        guard let latest = analysis.latest, analysis.segment != nil,
              let drainPerDay = analysis.drainPerDay, drainPerDay > 0 else { return nil }
        let observedCycle = analysis.cadence.cycleSeconds ?? cycleSeconds
        let awakeSeconds = analysis.cadence.awakeSeconds ?? defaultAwakeSeconds
        let drainPerHour = scaledDrainPerHour(drainPerDay / 24, observedCycleSeconds: observedCycle,
                                              awakeSeconds: awakeSeconds, cycleSeconds: cycleSeconds,
                                              deepSleep: analysis.deepSleep,
                                              nextAwakeSeconds: nextAwakeSeconds ?? awakeSeconds)
        if drainPerHour <= 0 { return nil }
        let elapsedHours = max(0, (now - latest.t) / 3_600_000)
        let hoursRemaining = max(0, latest.percent / drainPerHour - elapsedHours)
        return BatteryForecastResult(cycleSeconds: cycleSeconds, drainPerDay: drainPerHour * 24,
                                     hoursRemaining: hoursRemaining, emptyAt: now + hoursRemaining * 3_600_000)
    }

    /// How long the battery would last at `cycleSeconds` if the frame's
    /// plane drew its pictures (docs/server-rendering.md "Battery").
    public static func serverRenderForecast(_ analysis: BatteryAnalysis, cycleSeconds: Double, now: Double) -> ServerRenderForecast? {
        guard analysis.deepSleep, let sceneSeconds = analysis.sceneSeconds, sceneSeconds > serverPullSeconds else { return nil }
        let awakeSeconds = analysis.cadence.awakeSeconds ?? defaultAwakeSeconds
        if sceneSeconds >= awakeSeconds { return nil }
        let serverAwakeSeconds = awakeSeconds - sceneSeconds + serverPullSeconds
        guard let current = forecast(analysis, cycleSeconds: cycleSeconds, now: now),
              let server = forecast(analysis, cycleSeconds: cycleSeconds, now: now, awakeSeconds: serverAwakeSeconds),
              current.hoursRemaining > 0 else { return nil }
        return ServerRenderForecast(awakeSeconds: awakeSeconds, serverAwakeSeconds: serverAwakeSeconds,
                                    sceneSeconds: sceneSeconds, current: current, server: server,
                                    gain: server.hoursRemaining / current.hoursRemaining - 1)
    }

    /// Everything the battery sheet shows, from the metrics history and the frame.
    public static func analyze(_ metrics: [BatteryMetric], frame: [String: JSONValue]) -> BatteryAnalysis {
        let (samples, misreadCount) = samples(metrics)
        let latest = samples.last
        let cadence = cadence(samples)
        let deepSleep = samplesShowDeepSleep(samples, cadence) || frameDeepSleeps(frame, onBattery: latest?.onBattery)
        var analysis = BatteryAnalysis(latest: latest, samples: samples, misreadCount: misreadCount, segment: nil,
                                       cadence: cadence, sceneSeconds: sceneSecondsPerWake(samples),
                                       deepSleep: deepSleep, drainPerDay: nil, confidence: .none, reason: nil)
        guard let latest else {
            analysis.reason = .noSamples
            return analysis
        }
        if latest.onBattery == false {
            analysis.reason = .pluggedIn
            return analysis
        }
        guard let segment = dischargeSegments(samples).last, segment.samples.last == latest else {
            analysis.reason = .tooFewSamples
            return analysis
        }
        analysis.segment = segment
        let hours = (segment.end - segment.start) / 3_600_000
        if segment.samples.count < minFitSamples || hours < minFitHours {
            analysis.reason = .tooFewSamples
            return analysis
        }
        let pace = settledPace(segment)
        analysis.pace = pace
        // The drain is scaled from this cadence, so both come from the same wakes.
        if pace.start > segment.start { analysis.cadence = self.cadence(pace.samples) }
        let drainPerDay = pace.slopePerHour * 24
        if drainPerDay <= 0 {
            analysis.reason = .noDrain
            return analysis
        }
        analysis.drainPerDay = drainPerDay
        analysis.confidence = (pace.end - pace.start) / 3_600_000 >= goodFitHours && pace.samples.count >= goodFitSamples ? .good : .rough
        return analysis
    }

    /// The slider's cadence steps, with the observed one spliced in.
    public static func cycleOptions(observed: Double?) -> [Double] {
        var options = Set(forecastCycleOptions)
        if let observed, observed >= 30 { options.insert(jsRound(observed / 30) * 30) }
        return options.sorted()
    }

    /// The option nearest to a cadence (the slider's starting stop).
    public static func nearestCycleOption(_ options: [Double], _ cycleSeconds: Double?) -> Double {
        guard let first = options.first else { return 900 }
        guard let cycleSeconds else { return options.contains(900) ? 900 : first }
        var best = first
        for option in options where abs(log(option / cycleSeconds)) < abs(log(best / cycleSeconds)) {
            best = option
        }
        return best
    }

    // MARK: what the owner set

    static let presetWakeCheckSeconds: [String: Double] = [
        // frontend/src/utils/presetSleep.ts (test_esp32_animation.py keeps that list and the firmware's alike).
        "seeed_reterminal_sticky": 900,
        "seeed_reterminal_e1003": 900,
        "seeed_reterminal_e1004": 900,
        "picpak": 900,
    ]

    /// How often a sleeping frame checks in for commands and how often the
    /// scene showing re-renders. `scenes` and `activeSceneId` stand in for
    /// the frame's own when given (the app loads them apart).
    public static func wakeSettings(_ frame: [String: JSONValue], scenes: [JSONValue]? = nil,
                                    activeSceneId: String? = nil) -> FrameWakeSettings {
        let config = frame["device_config"]?.objectValue ?? [:]
        var checkIn: Double?
        if let own = frame["wake_check_seconds"].nonNull {
            checkIn = jsNumber(own)
        } else {
            let value = jsNumber(config["wakeCheckSeconds"].nonNull ?? config["wake_check_seconds"])
            if value.isFinite {
                checkIn = value
            } else if let preset = frame["hardware"]?["hardwarePreset"]?.stringValueIfString, !preset.isEmpty {
                checkIn = presetWakeCheckSeconds[preset]
            }
        }
        let active = activeSceneId ?? frame["active_scene_id"]?.stringValueIfString
        let list = scenes ?? frame["scenes"]?.arrayValue ?? []
        var render = 0.0
        if let active, !active.isEmpty,
           let scene = list.first(where: { SceneIds.refer($0["id"]?.stringValueIfString, active) }) {
            render = SceneForm.refreshSeconds(scene)
        }
        return FrameWakeSettings(
            checkInSeconds: checkIn.flatMap { $0 > 0 ? $0 : nil },
            renderSeconds: render > 0 ? render : nil
        )
    }

    // MARK: words (the SPA's, pinned by the corpus)

    /// "15 min", "1 h 30 min", "2 days".
    public static func formatCycle(_ seconds: Double) -> String {
        let minutes = Int(jsRound(seconds / 60))
        if minutes < 1 { return "\(Int(jsRound(seconds))) s" }
        if minutes < 60 { return "\(minutes) min" }
        let hours = minutes / 60
        let rest = minutes % 60
        if hours < 24 { return rest > 0 ? "\(hours) h \(rest) min" : "\(hours) h" }
        let days = hours / 24
        let restHours = hours % 24
        return restHours > 0 ? "\(days) d \(restHours) h" : "\(days) day\(days == 1 ? "" : "s")"
    }

    /// "about 18 days", "about 5 hours", "over a year".
    public static func formatRemaining(_ hours: Double) -> String {
        if hours >= maxForecastHours { return "over a year" }
        if hours < 1 { return "under an hour" }
        if hours < 48 {
            let rounded = Int(jsRound(hours))
            return "about \(rounded) hour\(rounded == 1 ? "" : "s")"
        }
        let days = hours / 24
        if days < 14 { return "about \(jsNumberText(jsRound(days * 2) / 2)) days" }
        if days < 90 { return "about \(Int(jsRound(days))) days" }
        let months = Int(jsRound(days / 30))
        return "about \(months) month\(months == 1 ? "" : "s")"
    }

    /// "4.2% / day", "12% / day", "0.35% / day".
    public static func formatDrain(_ perDay: Double) -> String {
        if perDay >= 10 { return "\(jsNumberText(jsRound(perDay)))% / day" }
        if perDay >= 1 { return "\(jsToFixed(perDay, 1))% / day" }
        return "\(jsToFixed(perDay, 2))% / day"
    }

    /// The word beside the charge: the power source when it is not the cell,
    /// else how the charge stands ("Full" only ever from a charger).
    public static func statusWord(_ status: BatteryPowerStatus?, tone: BatteryTone) -> String {
        switch status {
        case .charging: return "Charging"
        case .usb: return "On USB"
        case .full: return "Full"
        case .pluggedIn: return "Plugged in"
        case nil:
            switch tone {
            case .full, .ok: return "Good"
            case .low: return "Getting low"
            case .critical: return "Charge soon"
            }
        }
    }

    /// Why there is no forecast, in words.
    public static func reasonText(_ reason: BatteryNoForecastReason?, loading: Bool) -> String {
        if loading { return "Loading the battery history…" }
        switch reason {
        case .pluggedIn: return "On external power — nothing to forecast while it charges."
        case .noSamples: return "No battery readings yet."
        case .noDrain: return "No drain measured yet since the last charge — check back in a few hours."
        case .tooFewSamples, nil: return "Too few readings since the last charge to forecast — check back in a few hours."
        }
    }

    /// What a forecast stands on.
    public static func basis(_ analysis: BatteryAnalysis) -> String {
        let stretch = analysis.pace ?? analysis.segment
        let good = analysis.confidence == .good
        let readings = stretch?.samples.count ?? 0
        let span = formatCycle((stretch.map { $0.end - $0.start } ?? 0) / 1000)
        if let stretch, let segment = analysis.segment, stretch.start > segment.start {
            return "\(good ? "Based" : "Rough: based") on the last \(span) (\(readings) readings), since the pace changed."
        }
        return good
            ? "Based on \(readings) readings since the last charge."
            : "Rough: only \(span) of readings since the last charge."
    }

    /// "3.95 V": a reading's voltage.
    public static func voltsText(_ millivolts: Double) -> String { "\(jsToFixed(millivolts / 1000, 2)) V" }

    /// "×1.8", "×12": how many times longer the slider's pick lasts.
    public static func ratioText(_ ratio: Double) -> String {
        "×" + (ratio >= 10 ? jsNumberText(jsRound(ratio)) : jsToFixed(ratio, 1))
    }

    /// "12 days", "5 hours": a forecast's length without the "about".
    public static func formatExtra(_ hours: Double) -> String {
        let text = formatRemaining(hours)
        return text.hasPrefix("about ") ? String(text.dropFirst(6)) : text
    }

    /// What rendering on the server would change, in the SPA's words.
    public static func serverRenderText(_ offer: ServerRenderForecast, serverName: String, cloud: Bool) -> String {
        "The scene takes about \(jsNumberText(jsRound(offer.sceneSeconds))) s of every wake on the frame. "
            + "If \(serverName) drew the picture, the frame would only download it: about "
            + "\(jsNumberText(jsRound(offer.serverAwakeSeconds))) s awake per wake instead of "
            + "\(jsNumberText(jsRound(offer.awakeSeconds))) s."
            + (cloud ? " It counts as one of your plan's cloud-rendered frames." : "")
    }

    // MARK: JavaScript's arithmetic and number text

    /// `Math.round`: halves go up.
    static func jsRound(_ value: Double) -> Double {
        let floor = value.rounded(.down)
        return value - floor >= 0.5 ? floor + 1 : floor
    }

    /// A number as JavaScript writes it (whole numbers without a point).
    public static func jsNumberText(_ value: Double) -> String {
        if value.rounded() == value, abs(value) < 1e15 { return String(Int64(value)) }
        return String(value)
    }

    /// `Number.prototype.toFixed`: the exact binary value, rounded half up.
    static func jsToFixed(_ value: Double, _ digits: Int) -> String {
        let negative = value < 0
        let exact = String(format: "%.40f", abs(value))
        let parts = exact.split(separator: ".", maxSplits: 1)
        var integer = Array(parts[0])
        var fraction = Array(parts.count > 1 ? parts[1] : "")
        let roundUp = fraction.count > digits && fraction[digits] >= "5"
        fraction = Array(fraction.prefix(digits))
        while fraction.count < digits { fraction.append("0") }
        if roundUp {
            var all = integer + fraction
            var index = all.count - 1
            while index >= 0 {
                if all[index] == "9" {
                    all[index] = "0"
                    index -= 1
                } else {
                    all[index] = Character(String(all[index].wholeNumberValue! + 1))
                    break
                }
            }
            if index < 0 { all.insert("1", at: 0) }
            integer = Array(all.prefix(all.count - digits))
            fraction = Array(all.suffix(digits))
        }
        let text = digits > 0 ? String(integer) + "." + String(fraction) : String(integer)
        return negative && text.contains(where: { $0 != "0" && $0 != "." }) ? "-" + text : text
    }

    /// `Number(value)`: nil is undefined (NaN).
    static func jsNumber(_ value: JSONValue?) -> Double {
        guard let value else { return .nan }
        switch value {
        case .null: return 0
        case .bool(let flag): return flag ? 1 : 0
        case .number(let number): return number
        case .string(let text):
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { return 0 }
            return Double(trimmed) ?? .nan
        case .array(let items): return items.isEmpty ? 0 : .nan
        case .object: return .nan
        }
    }

    // MARK: the chart

    /// At most this many history points are drawn.
    public static let maxChartPoints = 300

    /// The history thinned to at most `maxChartPoints`, the newest kept.
    public static func chartPoints(_ samples: [BatterySample]) -> [BatterySample] {
        if samples.count <= maxChartPoints { return samples }
        let step = Double(samples.count) / Double(maxChartPoints)
        var picked = (0..<maxChartPoints).map { samples[Int((Double($0) * step).rounded(.down))] }
        picked.append(samples[samples.count - 1])
        return picked
    }

    /// The chart's time axis: the history (a day at least) to a day past the
    /// further forecast, never more than 90 days ahead.
    public static func chartWindow(_ analysis: BatteryAnalysis, forecasts: [BatteryForecastResult?], now: Double) -> (start: Double, end: Double) {
        let dayMs = 24.0 * 3_600_000
        let start = min(analysis.samples.first?.t ?? now, now - dayMs)
        let ends = forecasts.compactMap { $0 }.map { min($0.emptyAt, now + 90 * dayMs) }
        return (start, max(now + dayMs, ends.max() ?? -Double.infinity))
    }

    /// A forecast's dashed line: from the newest reading down to empty, or
    /// to where the axis ends. Percent and time pairs.
    public static func forecastLine(_ forecast: BatteryForecastResult?, latest: BatterySample?, end: Double)
        -> (from: (t: Double, percent: Double), to: (t: Double, percent: Double))? {
        guard let forecast, let latest else { return nil }
        let endT = min(forecast.emptyAt, end)
        let endP = endT >= forecast.emptyAt ? 0 : latest.percent * (1 - (endT - latest.t) / (forecast.emptyAt - latest.t))
        return ((latest.t, latest.percent), (endT, max(0, endP)))
    }
}

extension RenderOnServer {
    /// Whether the frame renders its own scenes now and could hand them to
    /// its plane: an ESP32 with a runtime, set to render locally. The gate
    /// of the battery sheet's "Render on the server" (the SPA's
    /// frameCouldRenderOnServer; docs/render-on-server-fixtures.json).
    public static func couldRenderOnServer(_ frame: [String: JSONValue], plane: PlaneKind) -> Bool {
        switch plane {
        case .cloud:
            let hardware = frame["hardware"]?.objectValue
            let platform = (hardware?["platform"]?.stringValueIfString ?? "").lowercased()
            return platform.hasPrefix("esp32") && canRenderItself(hardware: hardware)
                && cloudMode(renderMode: frame["render_mode"], hardware: hardware) == .local
        case .backend:
            guard frame["mode"]?.stringValueIfString == "embedded" else { return false }
            let platform = (frame["embedded"]?["platform"].nonNull?.stringValueIfString ?? "esp32-s3").lowercased()
            if !platform.hasPrefix("esp32") || backendThinPlatforms.contains(platform)
                || thinPlatformPrefixes.contains(where: { platform.hasPrefix($0) }) {
                return false
            }
            return backendMode(deviceConfig: frame["device_config"], embedded: frame["embedded"]) == .local
        }
    }
}

extension SceneForm {
    /// The scene's seconds between renders (the SPA's sceneRefreshSeconds,
    /// with no state): its refresh-interval field's value, else its settings'.
    public static func refreshSeconds(_ scene: JSONValue?) -> Double {
        let settingsDefault = { $0 == 0 ? defaultRefreshSeconds : $0 }(parseRefreshSeconds(scene?["settings"]?["refreshInterval"]))
        guard let field = stateFields(scene).first(where: { $0.role == refreshIntervalRole }) else { return settingsDefault }
        let own = parseRefreshSeconds(field.defaultValue)
        return own == 0 ? settingsDefault : own
    }
}
