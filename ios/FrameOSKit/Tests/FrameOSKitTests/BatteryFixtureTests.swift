import Foundation
import Testing
@testable import FrameOSKit

/// The iOS runner of docs/battery-fixtures.json (the SPA's runner is
/// cloud/apps/auth-web/src/test/shared-spa/battery-fixtures.test.ts), and of
/// the `couldRenderOnServer` section of docs/render-on-server-fixtures.json.
@Suite struct BatteryFixtureTests {
    let fixtures: JSONValue

    init() throws {
        fixtures = try RepoFixtures.json("docs/battery-fixtures.json")
    }

    func cases(_ section: String) throws -> [JSONValue] {
        try #require(fixtures[section]?.arrayValue, "\(section)")
    }

    /// Numbers to 1e-9 relative, as the SPA's runner holds them.
    func close(_ actual: Double?, _ expected: JSONValue?, _ label: String) {
        guard let expected = expected?.numberValueIfNumber else {
            #expect(actual == nil, "\(label): expected none, got \(String(describing: actual))")
            return
        }
        guard let actual else {
            Issue.record("\(label): expected \(expected), got none")
            return
        }
        #expect(abs(actual - expected) <= 1e-9 * max(1, abs(expected)), "\(label): \(actual) vs \(expected)")
    }

    @Test func wordsAndSteps() throws {
        for kase in try cases("tone") {
            let percent = try #require(kase["percent"]?.doubleValue)
            #expect(BatteryTone(percent: percent).rawValue == kase["expect"]?.stringValue, "tone \(percent)")
        }
        for kase in try cases("formatCycle") {
            let seconds = try #require(kase["seconds"]?.doubleValue)
            #expect(BatteryModel.formatCycle(seconds) == kase["expect"]?.stringValue, "formatCycle \(seconds)")
        }
        for kase in try cases("formatRemaining") {
            let hours = try #require(kase["hours"]?.doubleValue)
            #expect(BatteryModel.formatRemaining(hours) == kase["expect"]?.stringValue, "formatRemaining \(hours)")
        }
        for kase in try cases("formatDrain") {
            let perDay = try #require(kase["perDay"]?.doubleValue)
            #expect(BatteryModel.formatDrain(perDay) == kase["expect"]?.stringValue, "formatDrain \(perDay)")
        }
        for kase in try cases("statusWord") {
            let status = kase["status"]?.stringValueIfString.flatMap(BatteryPowerStatus.init(rawValue:))
            let tone = try #require(kase["tone"]?.stringValue.flatMap(BatteryTone.init(rawValue:)))
            #expect(BatteryModel.statusWord(status, tone: tone) == kase["expect"]?.stringValue, "\(kase)")
        }
        for kase in try cases("forecastReason") {
            let reason = kase["reason"]?.stringValueIfString.flatMap(BatteryNoForecastReason.init(rawValue:))
            #expect(BatteryModel.reasonText(reason, loading: kase["loading"]?.boolValue ?? false) == kase["expect"]?.stringValue, "\(kase)")
        }
        for kase in try cases("cycleOptions") {
            let observed = kase["observed"]?.numberValueIfNumber
            let options = BatteryModel.cycleOptions(observed: observed)
            #expect(options == (kase["options"]?.arrayValue ?? []).compactMap(\.doubleValue), "options \(String(describing: observed))")
            #expect(BatteryModel.nearestCycleOption(options, observed) == kase["nearest"]?.doubleValue, "nearest \(String(describing: observed))")
        }
    }

    @Test func misreadFlags() throws {
        for kase in try cases("misreadFlags") {
            let values = (kase["values"]?.arrayValue ?? []).map(\.numberValueIfNumber)
            let floor = try #require(kase["floor"]?.doubleValue)
            let expected = (kase["expect"]?.arrayValue ?? []).compactMap(\.boolValue)
            #expect(BatteryModel.misreadFlags(values, floor: floor) == expected, "\(kase["comment"]?.stringValue ?? "")")
        }
    }

    @Test func wakeSettings() throws {
        for kase in try cases("wakeSettings") {
            let label = kase["comment"]?.stringValue ?? ""
            let settings = BatteryModel.wakeSettings(kase["frame"]?.objectValue ?? [:])
            close(settings.checkInSeconds, kase["expect"]?["checkInSeconds"], "\(label): checkIn")
            close(settings.renderSeconds, kase["expect"]?["renderSeconds"], "\(label): render")
        }
    }

    @Test func analysis() throws {
        let all = try cases("analysis")
        #expect(all.count > 8)
        for kase in all {
            let name = kase["name"]?.stringValue ?? "?"
            let want = try #require(kase["expect"])
            let now = try #require(kase["now"]?.doubleValue)
            let metrics = (kase["metrics"]?.arrayValue ?? []).map {
                BatteryMetric(timestamp: $0["timestamp"]?.stringValue ?? "", metrics: $0["metrics"]?.objectValue ?? [:])
            }
            let analysis = BatteryModel.analyze(metrics, frame: kase["frame"]?.objectValue ?? [:])

            #expect(analysis.samples.count == want["samples"]?.intValue, "\(name): samples")
            #expect(analysis.misreadCount == want["misreadCount"]?.intValue, "\(name): misreadCount")
            if let latest = want["latest"], !latest.isNull {
                close(analysis.latest?.t, latest["t"], "\(name): latest.t")
                close(analysis.latest?.percent, latest["percent"], "\(name): latest.percent")
                close(analysis.latest?.millivolts, latest["millivolts"], "\(name): latest.millivolts")
                #expect(analysis.latest?.wakeCause == latest["wakeCause"]?.stringValueIfString, "\(name): wakeCause")
            } else {
                #expect(analysis.latest == nil, "\(name): no latest")
            }
            let tone = BatteryTone(percent: analysis.latest?.percent ?? 0)
            let status = BatteryModel.powerStatus(analysis.latest)
            #expect(tone.rawValue == want["tone"]?.stringValue, "\(name): tone")
            #expect(status?.rawValue == want["powerStatus"]?.stringValueIfString, "\(name): powerStatus")
            #expect(BatteryModel.statusWord(status, tone: tone) == want["statusWord"]?.stringValue, "\(name): statusWord")

            if let segment = want["segment"], !segment.isNull {
                close(analysis.segment?.start, segment["start"], "\(name): segment.start")
                close(analysis.segment?.end, segment["end"], "\(name): segment.end")
                #expect(analysis.segment?.samples.count == segment["samples"]?.intValue, "\(name): segment.samples")
                close(analysis.segment?.startPercent, segment["startPercent"], "\(name): segment.startPercent")
                close(analysis.segment?.endPercent, segment["endPercent"], "\(name): segment.endPercent")
            } else {
                #expect(analysis.segment == nil, "\(name): no segment")
            }
            if let pace = want["pace"], !pace.isNull {
                close(analysis.pace?.start, pace["start"], "\(name): pace.start")
                #expect(analysis.pace?.samples.count == pace["samples"]?.intValue, "\(name): pace.samples")
            } else {
                #expect(analysis.pace == nil, "\(name): no pace")
            }
            close(analysis.cadence.cycleSeconds, want["cadence"]?["cycleSeconds"], "\(name): cycleSeconds")
            close(analysis.cadence.awakeSeconds, want["cadence"]?["awakeSeconds"], "\(name): awakeSeconds")
            close(analysis.sceneSeconds, want["sceneSeconds"], "\(name): sceneSeconds")
            #expect(analysis.deepSleep == want["deepSleep"]?.boolValue, "\(name): deepSleep")
            close(analysis.drainPerDay, want["drainPerDay"], "\(name): drainPerDay")
            #expect(analysis.confidence.rawValue == want["confidence"]?.stringValue, "\(name): confidence")
            #expect(analysis.reason?.rawValue == want["reason"]?.stringValueIfString, "\(name): reason")
            #expect(BatteryModel.reasonText(analysis.reason, loading: false) == want["reasonText"]?.stringValue, "\(name): reasonText")
            #expect((analysis.drainPerDay != nil ? BatteryModel.basis(analysis) : nil) == want["basis"]?.stringValueIfString, "\(name): basis")

            let options = BatteryModel.cycleOptions(observed: analysis.cadence.cycleSeconds)
            #expect(options == (want["cycleOptions"]?.arrayValue ?? []).compactMap(\.doubleValue), "\(name): cycleOptions")
            #expect(BatteryModel.nearestCycleOption(options, analysis.cadence.cycleSeconds) == want["observedCycle"]?.doubleValue, "\(name): observedCycle")
            let forecasts = want["forecasts"]?.arrayValue ?? []
            #expect(forecasts.count == options.count, "\(name): one forecast per option")
            for (cycle, expected) in zip(options, forecasts) {
                let forecast = BatteryModel.forecast(analysis, cycleSeconds: cycle, now: now)
                let at = "\(name): forecast at \(cycle)"
                if expected.isNull {
                    #expect(forecast == nil, "\(at)")
                    continue
                }
                #expect(forecast?.cycleSeconds == expected["cycleSeconds"]?.doubleValue, "\(at)")
                close(forecast?.drainPerDay, expected["drainPerDay"], at)
                close(forecast?.hoursRemaining, expected["hoursRemaining"], at)
                close(forecast?.emptyAt, expected["emptyAt"], at)
            }
            for expected in want["serverRender"]?.arrayValue ?? [] {
                let cycle = try #require(expected["cycleSeconds"]?.doubleValue)
                let offer = BatteryModel.serverRenderForecast(analysis, cycleSeconds: cycle, now: now)
                let at = "\(name): server render at \(cycle)"
                if expected["offer"] != nil {
                    #expect(offer == nil, "\(at)")
                    continue
                }
                close(offer?.awakeSeconds, expected["awakeSeconds"], at)
                close(offer?.serverAwakeSeconds, expected["serverAwakeSeconds"], at)
                close(offer?.sceneSeconds, expected["sceneSeconds"], at)
                close(offer?.current.hoursRemaining, expected["currentHours"], at)
                close(offer?.server.hoursRemaining, expected["serverHours"], at)
                close(offer?.gain, expected["gain"], at)
            }
        }
    }

    @Test func couldRenderOnServer() throws {
        let corpus = try RepoFixtures.json("docs/render-on-server-fixtures.json")
        let all = try #require(corpus["couldRenderOnServer"]?.arrayValue)
        #expect(all.count > 10)
        for kase in all {
            let plane = try #require(PlaneKind(rawValue: kase["plane"]?.stringValue ?? ""))
            let frame = kase["frame"]?.objectValue ?? [:]
            #expect(RenderOnServer.couldRenderOnServer(frame, plane: plane) == kase["expect"]?.boolValue, "\(kase)")
        }
    }

    /// The sheet's own words, as the SPA's popover writes them inline.
    @Test func newestPercent() throws {
        let cases = try #require(fixtures["newestPercent"]?.arrayValue)
        #expect(cases.count >= 6)
        for kase in cases {
            let metrics = (kase["metrics"]?.arrayValue ?? []).map {
                BatteryMetric(timestamp: $0["timestamp"]?.stringValue ?? "", metrics: $0["metrics"]?.objectValue ?? [:])
            }
            let want = kase["expect"]?.doubleValue.map { Int($0) }
            #expect(BatteryModel.percent(of: BatteryModel.newestReading(metrics)) == want, "\(kase["comment"]?.stringValue ?? "")")
        }
    }

    @Test func sheetWords() {
        #expect(BatteryModel.voltsText(3955) == "3.96 V")
        #expect(BatteryModel.voltsText(4100) == "4.10 V")
        #expect(BatteryModel.ratioText(1.84) == "×1.8")
        #expect(BatteryModel.ratioText(12.5) == "×13")
        #expect(BatteryModel.formatExtra(30 * 24) == "30 days")
        #expect(BatteryModel.formatExtra(10_000) == "over a year")
        let forecast = BatteryForecastResult(cycleSeconds: 1800, drainPerDay: 4, hoursRemaining: 400, emptyAt: 0)
        let offer = ServerRenderForecast(awakeSeconds: 43.6, serverAwakeSeconds: 25.5, sceneSeconds: 21.1,
                                         current: forecast, server: forecast, gain: 0.5)
        #expect(BatteryModel.serverRenderText(offer, serverName: "FrameOS Cloud", cloud: true) ==
            "The scene takes about 21 s of every wake on the frame. If FrameOS Cloud drew the picture, the frame would only download it: about 26 s awake per wake instead of 44 s. It counts as one of your plan's cloud-rendered frames.")
        #expect(BatteryModel.serverRenderText(offer, serverName: "the backend", cloud: false).hasSuffix("instead of 44 s."))
    }

    @Test func chartHelpers() {
        let samples = (0..<700).map { BatterySample(t: Double($0) * 60_000, percent: 90 - Double($0) / 100) }
        let points = BatteryModel.chartPoints(samples)
        #expect(points.count == BatteryModel.maxChartPoints + 1)
        #expect(points.first == samples.first && points.last == samples.last)

        let latest = BatterySample(t: 0, percent: 50)
        let forecast = BatteryForecastResult(cycleSeconds: 900, drainPerDay: 10, hoursRemaining: 120, emptyAt: 120 * 3_600_000)
        let full = BatteryModel.forecastLine(forecast, latest: latest, end: 200 * 3_600_000)
        #expect(full?.to.t == forecast.emptyAt && full?.to.percent == 0)
        let cut = BatteryModel.forecastLine(forecast, latest: latest, end: 60 * 3_600_000)
        #expect(cut?.to.t == 60 * 3_600_000 && cut?.to.percent == 25)
    }
}

extension BatterySample {
    init(t: Double, percent: Double) {
        self.init(t: t, percent: percent, millivolts: nil, onBattery: true, uptimeSeconds: nil, renders: nil,
                  wakeCause: nil, usbPower: nil, charging: nil, renderSceneMs: nil)
    }
}
