import Charts
import FrameOSKit
import SwiftUI

/// What the battery has been doing and how long it will last: the SPA's
/// battery popover (`FrameBatteryPopover.tsx`), opened from the charge on a
/// frame's status line. The model and its words are the kit's
/// (`BatteryModel`, replaying docs/battery-fixtures.json); this is the page.
struct BatterySheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let frameId: String
    /// The frame's scenes and the one showing, when the page that opens the
    /// sheet has them (a frame's page): its re-render interval comes from them.
    var scenes: [JSONValue]?
    var activeSceneId: String?

    @State private var metrics: [BatteryMetric] = []
    @State private var loaded = false
    @State private var error: String?
    /// The slider's pick; nil is the cadence measured.
    @State private var selectedCycle: Double?

    var body: some View {
        NavigationStack {
            Group {
                if let frame = app.frame(frameId) {
                    page(frame)
                } else {
                    Text("This frame is gone.").foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Battery")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .task { await load() }
    }

    func load() async {
        guard let service = app.service, let frame = app.frame(frameId) else { return }
        do {
            metrics = try await service.batteryHistory(frame)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
        loaded = true
    }

    @ViewBuilder func page(_ frame: Frame) -> some View {
        let now = FrameTime.nowMs()
        let plane = app.current?.kind ?? .cloud
        let analysis = BatteryModel.analyze(metrics, frame: frame.raw)
        let options = BatteryModel.cycleOptions(observed: analysis.cadence.cycleSeconds)
        let observed = BatteryModel.nearestCycleOption(options, analysis.cadence.cycleSeconds)
        let selected = selectedCycle.flatMap { options.contains($0) ? $0 : nil } ?? observed
        let current = BatteryModel.forecast(analysis, cycleSeconds: observed, now: now)
        let picked = selected == observed ? current : BatteryModel.forecast(analysis, cycleSeconds: selected, now: now)
        let percent = analysis.latest?.percent ?? Double(BatteryReading(app.batteryMetrics(frame))?.percent ?? 0)
        let tone = BatteryTone(percent: percent)
        let loading = !loaded

        List {
            if let error { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
            Section { header(analysis, percent: percent, tone: tone, now: now) }
            facts(frame, analysis, loading: loading, plane: plane)
            Section {
                BatteryChart(analysis: analysis, current: current, picked: selected == observed ? nil : picked, tone: tone, now: now)
                    .padding(.vertical, 6)
            }
            forecastSection(analysis, loading: loading, options: options, observed: observed, selected: selected,
                            current: current, picked: picked)
            serverOffer(frame, analysis, plane: plane, cycleSeconds: selected, now: now)
            Section {
                NavigationLink {
                    MetricsView(frameId: frameId)
                } label: { Label("Open metrics", systemImage: "chart.xyaxis.line") }
                NavigationLink {
                    FrameSettingsView(frameId: frameId)
                } label: { Label("Power settings", systemImage: "bolt.badge.clock") }
            }
        }
        .groupedList()
        .refreshable { await load() }
    }

    // MARK: the charge

    func header(_ analysis: BatteryAnalysis, percent: Double, tone: BatteryTone, now: Double) -> some View {
        let status = BatteryModel.powerStatus(analysis.latest)
        let latest = analysis.latest
        let volts = latest?.millivolts.map { BatteryModel.voltsText($0) + " · " } ?? ""
        let read = latest.map { "read \(FrameTime.relative($0.t, now: now) ?? "just now")" } ?? "from the last check-in"
        return HStack(spacing: 14) {
            BatteryGlyph(percent: percent, color: tone.color, pluggedIn: status != nil)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("\(BatteryModel.jsNumberText(percent))%")
                        .font(.title.weight(.semibold))
                        .monospacedDigit()
                    Text(BatteryModel.statusWord(status, tone: tone))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(tone.color)
                }
                Text(volts + read)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    // MARK: what was measured, beside what the owner set

    @ViewBuilder func facts(_ frame: Frame, _ analysis: BatteryAnalysis, loading: Bool, plane: PlaneKind) -> some View {
        // An empty list is one still loading: the frame's own row stands in.
        let settings = BatteryModel.wakeSettings(frame.raw, scenes: scenes?.isEmpty == false ? scenes : nil,
                                                 activeSceneId: activeSceneId ?? app.service?.activeSceneId(frame))
        // The check-ins only happen while the frame sleeps between renders.
        let checkIn = analysis.deepSleep ? settings.checkInSeconds : nil
        let placeholder = loading ? "…" : "—"
        let cadence = analysis.cadence
        let wakeCause = analysis.latest?.wakeCause.map { " · woke by \($0)" } ?? ""
        Section {
            LabeledContent("Wakes up", value: cadence.cycleSeconds.map { "every \(BatteryModel.formatCycle($0))" } ?? placeholder)
            LabeledContent("Awake per wake",
                           value: cadence.awakeSeconds.map { "\(BatteryModel.jsNumberText($0.rounded())) s\(wakeCause)" } ?? placeholder)
            if let render = settings.renderSeconds {
                LabeledContent("Re-renders", value: "every \(BatteryModel.formatCycle(render))")
            }
            if let checkIn {
                LabeledContent("Checks in", value: "every \(BatteryModel.formatCycle(checkIn))")
            }
            LabeledContent("Drain", value: analysis.drainPerDay.map { BatteryModel.formatDrain($0) } ?? placeholder)
            LabeledContent("Since last charge", value: sinceLastCharge(analysis, placeholder: placeholder))
        } footer: {
            if let segment = analysis.segment {
                let misreads = analysis.misreadCount
                Text("\(segment.samples.count) readings on battery\(misreads > 0 ? ", \(misreads) misread\(misreads == 1 ? "" : "s") ignored" : "").")
            }
        }
        .monospacedDigit()
    }

    func sinceLastCharge(_ analysis: BatteryAnalysis, placeholder: String) -> String {
        if let segment = analysis.segment {
            return "\(Self.day(segment.start)) · \(BatteryModel.jsNumberText(segment.startPercent))% → \(BatteryModel.jsNumberText(segment.endPercent))%"
        }
        let count = analysis.samples.count
        return count > 0 ? "\(count) reading\(count == 1 ? "" : "s")" : placeholder
    }

    // MARK: the forecast

    @ViewBuilder func forecastSection(_ analysis: BatteryAnalysis, loading: Bool, options: [Double], observed: Double,
                                      selected: Double, current: BatteryForecastResult?,
                                      picked: BatteryForecastResult?) -> some View {
        Section("Forecast") {
            if let current {
                VStack(alignment: .leading, spacing: 3) {
                    (Text("At this pace: \(BatteryModel.formatRemaining(current.hoursRemaining)) left").fontWeight(.semibold)
                        + Text(current.hoursRemaining < BatteryModel.maxForecastHours ? " · empty around \(Self.day(current.emptyAt))" : "")
                        .foregroundColor(.secondary))
                        .font(.subheadline)
                    Text(BatteryModel.basis(analysis)).font(.caption).foregroundStyle(.secondary)
                }
                if analysis.deepSleep {
                    cycleSlider(options: options, observed: observed, selected: selected, current: current, picked: picked)
                } else {
                    Text("Deep sleep is off, so the frame stays awake between renders and the refresh interval barely changes the drain. Turn on deep sleep in Power settings to trade refreshes for battery life.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            } else {
                Text(BatteryModel.reasonText(analysis.reason, loading: loading))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder func cycleSlider(options: [Double], observed: Double, selected: Double,
                                  current: BatteryForecastResult, picked: BatteryForecastResult?) -> some View {
        let isCurrent = selected == observed
        let index = Double(options.firstIndex(of: selected) ?? 0)
        let ratio = (picked?.hoursRemaining ?? 0) / max(1, current.hoursRemaining)
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                (Text("If it woke ") + Text("every \(BatteryModel.formatCycle(selected))").fontWeight(.semibold)
                    + Text(isCurrent ? " (as now)" : "").foregroundColor(.secondary))
                Spacer(minLength: 8)
                (Text(picked.map { BatteryModel.formatRemaining($0.hoursRemaining) } ?? "—")
                    .fontWeight(.semibold)
                    .foregroundColor(isCurrent ? .primary : BatteryChart.pickedColor)
                    + Text(!isCurrent && picked != nil ? " · \(BatteryModel.ratioText(ratio))" : "").foregroundColor(.secondary))
                    .monospacedDigit()
            }
            .font(.subheadline)
            Slider(value: Binding(
                get: { index },
                set: { value in
                    let cycle = options[max(0, min(options.count - 1, Int(value.rounded())))]
                    selectedCycle = cycle == observed ? nil : cycle
                }
            ), in: 0...Double(max(1, options.count - 1)), step: 1) {
                Text("Wake interval for the forecast")
            } minimumValueLabel: {
                Text(BatteryModel.formatCycle(options.first ?? 60)).font(.caption2)
            } maximumValueLabel: {
                Text(BatteryModel.formatCycle(options.last ?? 86400)).font(.caption2)
            }
            .tint(BatteryChart.pickedColor)
            if !isCurrent, let picked {
                Text("\(BatteryModel.formatDrain(picked.drainPerDay)) · empty around \(Self.day(picked.emptyAt)). Set the scene's refresh interval to make it so.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: rendering on the server

    @ViewBuilder func serverOffer(_ frame: Frame, _ analysis: BatteryAnalysis, plane: PlaneKind, cycleSeconds: Double,
                                  now: Double) -> some View {
        if RenderOnServer.couldRenderOnServer(frame.raw, plane: plane),
           let offer = BatteryModel.serverRenderForecast(analysis, cycleSeconds: cycleSeconds, now: now),
           offer.gain >= BatteryModel.serverRenderMinGain {
            let serverName = plane == .cloud ? "FrameOS Cloud" : "the backend"
            let extra = offer.server.hoursRemaining - offer.current.hoursRemaining
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Rendered on ") + Text(serverName).fontWeight(.semibold)
                        Spacer(minLength: 8)
                        (Text(BatteryModel.formatRemaining(offer.server.hoursRemaining)).fontWeight(.semibold)
                            .foregroundColor(BatteryChart.pickedColor)
                            + Text(extra >= 1 ? " · \(BatteryModel.formatExtra(extra)) more" : "").foregroundColor(.secondary))
                            .monospacedDigit()
                    }
                    .font(.subheadline)
                    Text(BatteryModel.serverRenderText(offer, serverName: serverName, cloud: plane == .cloud))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 2)
                NavigationLink {
                    FrameSettingsView(frameId: frameId)
                } label: {
                    Text("Render on the server").foregroundStyle(BatteryChart.pickedColor)
                }
            }
        }
    }

    /// "Dec 21": a day as the SPA's popover writes it.
    static func day(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(.dateTime.month(.abbreviated).day())
    }
}

extension BatteryTone {
    /// The charge band's color, the SPA's (`toneFill`).
    var color: Color {
        switch self {
        case .full, .ok: Color(red: 0x10 / 255, green: 0xB9 / 255, blue: 0x81 / 255)
        case .low: Color(red: 0xF5 / 255, green: 0x9E / 255, blue: 0x0B / 255)
        case .critical: Color(red: 0xEF / 255, green: 0x44 / 255, blue: 0x44 / 255)
        }
    }
}

/// A large battery, filled to its charge in the band's color, with a bolt
/// on external power.
struct BatteryGlyph: View {
    let percent: Double
    let color: Color
    let pluggedIn: Bool

    var body: some View {
        HStack(spacing: 2) {
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(.secondary, lineWidth: 2)
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                    .fill(color)
                    .frame(width: max(0, 48 * min(100, percent) / 100), height: 20)
                    .padding(.leading, 4)
            }
            .frame(width: 56, height: 28)
            RoundedRectangle(cornerRadius: 1.5).fill(.secondary).frame(width: 4, height: 12)
        }
        .overlay {
            if pluggedIn {
                Image(systemName: "bolt.fill")
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(.white)
                    .shadow(color: .black.opacity(0.6), radius: 0.5)
                    .offset(x: -3)
            }
        }
        .accessibilityHidden(true)
    }
}

/// Charge over time: the history solid, the forecasts dashed from the newest
/// reading down to empty (the cadence measured in the band's color, the
/// slider's pick in blue), a day past the further forecast at the right.
struct BatteryChart: View {
    static let pickedColor = Color(red: 0x3B / 255, green: 0x82 / 255, blue: 0xF6 / 255)

    let analysis: BatteryAnalysis
    let current: BatteryForecastResult?
    /// The slider's pick, when it is not the cadence measured.
    let picked: BatteryForecastResult?
    let tone: BatteryTone
    let now: Double

    var body: some View {
        let window = BatteryModel.chartWindow(analysis, forecasts: [current, picked], now: now)
        let points = BatteryModel.chartPoints(analysis.samples)
        let latest = analysis.latest
        Chart {
            ForEach(Array(points.enumerated()), id: \.offset) { _, sample in
                LineMark(x: .value("Time", date(sample.t)), y: .value("Charge", sample.percent), series: .value("Line", "history"))
                    .foregroundStyle(tone.color)
                    .lineStyle(StrokeStyle(lineWidth: 2, lineJoin: .round))
            }
            if let line = BatteryModel.forecastLine(current, latest: latest, end: window.end) {
                forecast(line, name: "now", color: tone.color.opacity(0.8))
            }
            if let line = BatteryModel.forecastLine(picked, latest: latest, end: window.end) {
                forecast(line, name: "picked", color: Self.pickedColor)
            }
            RuleMark(x: .value("Now", date(now)))
                .foregroundStyle(.secondary.opacity(0.6))
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [2, 3]))
                .annotation(position: .top, alignment: .leading) {
                    Text("now").font(.caption2).foregroundStyle(.secondary)
                }
            if let latest {
                PointMark(x: .value("Time", date(latest.t)), y: .value("Charge", latest.percent))
                    .foregroundStyle(tone.color)
                    .symbolSize(30)
            }
        }
        .chartXScale(domain: date(window.start)...date(window.end))
        .chartYScale(domain: 0...100)
        .chartYAxis {
            AxisMarks(position: .leading, values: [0, 50, 100]) { value in
                AxisGridLine()
                AxisValueLabel { Text("\(value.as(Int.self) ?? 0)%") }
            }
        }
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: 5)) { _ in
                AxisValueLabel(format: .dateTime.month(.abbreviated).day())
            }
        }
        .overlay {
            if points.isEmpty {
                Text("No readings yet").font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(height: 160)
        .accessibilityLabel("Battery charge history and forecast")
    }

    @ChartContentBuilder func forecast(_ line: (from: (t: Double, percent: Double), to: (t: Double, percent: Double)),
                                       name: String, color: Color) -> some ChartContent {
        LineMark(x: .value("Time", date(line.from.t)), y: .value("Charge", line.from.percent), series: .value("Line", name))
            .foregroundStyle(color)
            .lineStyle(StrokeStyle(lineWidth: 1.75, dash: [4, 3]))
        LineMark(x: .value("Time", date(line.to.t)), y: .value("Charge", line.to.percent), series: .value("Line", name))
            .foregroundStyle(color)
            .lineStyle(StrokeStyle(lineWidth: 1.75, dash: [4, 3]))
    }

    func date(_ ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }
}
