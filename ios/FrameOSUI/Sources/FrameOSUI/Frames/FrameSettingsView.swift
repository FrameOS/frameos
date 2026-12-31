import FrameOSKit
import SwiftUI

/// The frame's settings a phone edits (the SPA's settings panel, the part
/// that is not hardware wiring). On the cloud only the keys this frame's
/// profile and firmware take are drawn (docs/cloud-frames-contract.json);
/// on a backend, Save also deploys them.
struct FrameSettingsView: View {
    @Environment(AppModel.self) private var app
    let frameId: String
    @State private var edits: [String: JSONValue] = [:]
    @State private var name = ""

    var body: some View {
        if let frame = app.frame(frameId), let service = app.service {
            let keys = service.editableSettings(frame)
            Form {
                Section("Name") {
                    TextField("Name", text: $name)
                        .onAppear { name = frame.name }
                    if name.trimmingCharacters(in: .whitespaces) != frame.name && !name.trimmingCharacters(in: .whitespaces).isEmpty {
                        AsyncButton {
                            await app.perform("Rename") {
                                try await service.rename(frame, to: name.trimmingCharacters(in: .whitespaces))
                                await app.reloadFrame(frameId)
                                return ActionOutcome(kind: .done, message: "Renamed.")
                            }
                        } label: { Text("Rename") }
                    }
                }

                Section {
                    if keys.contains("render_scale") {
                        Picker("Render scale", selection: doubleBinding("render_scale", frame, fallback: 0)) {
                            Text("Automatic").tag(0.0)
                            ForEach([1.0, 1.5, 2.0, 3.0], id: \.self) { Text("\($0.formatted())×").tag($0) }
                        }
                    }
                    if keys.contains("rotate") {
                        Picker("Rotation", selection: intBinding("rotate", frame, fallback: 0)) {
                            ForEach([0, 90, 180, 270], id: \.self) { Text("\($0)°").tag($0) }
                        }
                    }
                    if keys.contains("scaling_mode") {
                        Picker("Scaling", selection: stringBinding("scaling_mode", frame, fallback: "contain")) {
                            Text("Contain").tag("contain")
                            Text("Cover").tag("cover")
                            Text("Stretch").tag("stretch")
                            Text("Center").tag("center")
                        }
                    }
                    if keys.contains("flip") {
                        Picker("Flip", selection: stringBinding("flip", frame, fallback: "")) {
                            Text("None").tag("")
                            Text("Horizontal").tag("horizontal")
                            Text("Vertical").tag("vertical")
                            Text("Both").tag("both")
                        }
                    }
                } header: {
                    Text("Display")
                }

                Section {
                    if keys.contains("timezone") {
                        let zone = stringBinding("timezone", frame, fallback: "")
                        Picker("Time zone", selection: zone) {
                            Text("Not set").tag("")
                            // The frame's own zone even when this phone does not list it ("UTC").
                            if !zone.wrappedValue.isEmpty && !TimeZone.knownTimeZoneIdentifiers.contains(zone.wrappedValue) {
                                Text(zone.wrappedValue).tag(zone.wrappedValue)
                            }
                            ForEach(TimeZone.knownTimeZoneIdentifiers, id: \.self) { Text($0).tag($0) }
                        }
                    }
                    if keys.contains("frame_settings_on_screen") {
                        Toggle("Settings on the frame's screen", isOn: boolBinding("frame_settings_on_screen", frame, fallback: true))
                    }
                    if keys.contains("debug") {
                        Toggle("Debug logging", isOn: boolBinding("debug", frame, fallback: false))
                    }
                } header: {
                    Text("Behavior")
                }

                if keys.contains("deep_sleep") || keys.contains("deep_sleep_on_battery") {
                    Section {
                        if keys.contains("deep_sleep") {
                            Toggle("Sleep between renders", isOn: boolBinding("deep_sleep", frame, fallback: false))
                        }
                        if keys.contains("deep_sleep_on_battery") {
                            Toggle("Sleep when on battery", isOn: boolBinding("deep_sleep_on_battery", frame, fallback: false))
                        }
                        if keys.contains("wake_check_seconds") {
                            LabeledContent("Check in every (seconds)") {
                                TextField("0", value: doubleBinding("wake_check_seconds", frame, fallback: 0), format: .number)
                                    .multilineTextAlignment(.trailing)
                                    .numberInput(decimal: false)
                            }
                        }
                    } header: {
                        Text("Power")
                    } footer: {
                        Text("A sleeping frame takes changes when it wakes.")
                    }
                }

                let sleepSection = keys.contains("deep_sleep") || keys.contains("deep_sleep_on_battery")
                if let choice = service.renderOnServerChoice(frame) {
                    let mode = renderModeBinding(frame, service)
                    Section {
                        Picker("Render scenes", selection: mode) {
                            Text("On the frame (default)").tag(RenderMode.local)
                            Text(choice.remoteLabel).tag(RenderMode.remote)
                        }
                        .disabled(choice.disabledReason != nil)
                    } header: {
                        if !sleepSection { Text("Power") }
                    } footer: {
                        if let reason = choice.disabledReason {
                            Text(reason)
                        } else if mode.wrappedValue == .remote, let note = choice.note {
                            Text(choice.explanation + "\n\n" + note)
                        } else {
                            Text(choice.explanation)
                        }
                    }
                }
                if let cpu = service.cpuModeChoice(frame) {
                    Section {
                        Picker("Processor speed", selection: cpuModeBinding(frame, service)) {
                            ForEach(cpu.choices, id: \.value) { Text($0.label).tag($0.value) }
                        }
                        .disabled(cpu.disabledReason != nil)
                        if let reported = cpu.reported {
                            Text(reported).font(.callout).foregroundStyle(.secondary)
                        }
                    } header: {
                        if cpu.linux { Text("Processor") }
                        else if !sleepSection && service.renderOnServerChoice(frame) == nil { Text("Power") }
                    } footer: {
                        Text(cpu.disabledReason ?? cpu.text)
                    }
                }

                if let sound = service.soundChoice(frame) {
                    let volume = volumeBinding(frame, service)
                    Section {
                        LabeledContent("Volume") {
                            HStack {
                                Slider(value: volume, in: 0...100, step: 5)
                                Text("\(Int(volume.wrappedValue))%").monospacedDigit().frame(minWidth: 44, alignment: .trailing)
                            }
                        }
                        .disabled(sound.disabledReason != nil)
                        Toggle("Mute", isOn: mutedBinding(frame, service))
                            .disabled(sound.disabledReason != nil)
                        if sound.linux {
                            let media = soundRouteBinding("media", frame, service)
                            Picker("Media plays on", selection: media) {
                                ForEach(FrameSound.choices(sound.outputs, chosen: media.wrappedValue, kind: "media"), id: \.value) {
                                    Text($0.label).tag($0.value)
                                }
                            }
                            .disabled(sound.disabledReason != nil)
                            let signals = soundRouteBinding("feedback", frame, service)
                            Picker("Signals sound on", selection: signals) {
                                ForEach(FrameSound.choices(sound.outputs, chosen: signals.wrappedValue, kind: "feedback"), id: \.value) {
                                    Text($0.label).tag($0.value)
                                }
                            }
                            .disabled(sound.disabledReason != nil)
                        }
                    } header: {
                        Text("Sound")
                    } footer: {
                        Text(sound.text)
                    }
                }

                if let microphone = service.microphoneChoice(frame) {
                    let gain = inputGainBinding(frame, service)
                    Section {
                        Toggle("Microphone off", isOn: microphoneOffBinding(frame, service))
                            .disabled(microphone.disabledReason != nil)
                        LabeledContent("Input gain") {
                            HStack {
                                Slider(value: gain, in: Double(FrameSound.gainRange.lowerBound)...Double(FrameSound.gainRange.upperBound), step: 1)
                                Text(FrameSound.gainLabel(Int(gain.wrappedValue))).monospacedDigit()
                                    .frame(minWidth: 56, alignment: .trailing)
                            }
                        }
                        .disabled(microphone.disabledReason != nil)
                        if microphone.linux {
                            let record = inputRouteBinding("record", frame, service)
                            Picker("Record from", selection: record) {
                                ForEach(FrameSound.inputChoices(microphone.inputs, chosen: record.wrappedValue, use: "record"), id: \.value) {
                                    Text($0.label).tag($0.value)
                                }
                            }
                            .disabled(microphone.disabledReason != nil)
                            let voice = inputRouteBinding("voice", frame, service)
                            Picker("Voice chat hears", selection: voice) {
                                ForEach(FrameSound.inputChoices(microphone.inputs, chosen: voice.wrappedValue, use: "voice"), id: \.value) {
                                    Text($0.label).tag($0.value)
                                }
                            }
                            .disabled(microphone.disabledReason != nil)
                        }
                    } header: {
                        Text("Microphone")
                    } footer: {
                        Text(microphone.text)
                    }
                }

                if let wave = service.epaperWaveformChoice(frame) {
                    let picked = epaperWaveformBinding(frame, service)
                    Section {
                        Picker("Waveform", selection: picked) {
                            ForEach(wave.options) { option in
                                Text(option.isStock ? "\(option.title) (the panel's own)" : "\(option.title) (experimental)")
                                    .tag(option.id)
                            }
                        }
                        .disabled(wave.disabledReason != nil)
                        let chosen = EpaperWaveforms.waveform(picked.wrappedValue)
                        if !chosen.isStock {
                            Text(EpaperWaveforms.risk).font(.callout).bold().foregroundStyle(.red)
                            // Whose work it is, right under the risk.
                            if let url = URL(string: chosen.credit.url) {
                                Link(chosen.credit.work, destination: url)
                            }
                            if let author = URL(string: chosen.credit.authorUrl) {
                                Link("by \(chosen.credit.author)", destination: author)
                            }
                            // The frame alone reads the options: one text field, nothing checked here.
                            let options = epaperWaveformOptionsBinding(frame, service)
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Options").font(.subheadline)
                                TextField("Options", text: options, prompt: Text(chosen.optionsText))
                                    .plainInput()
                                    .disabled(wave.disabledReason != nil)
                                    .onChange(of: options.wrappedValue) { _, typed in
                                        let kept = EpaperWaveforms.optionsInput(typed)
                                        if kept != typed { options.wrappedValue = kept }
                                    }
                                Text(EpaperWaveforms.optionsHelp(of: chosen)).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    } header: {
                        Text("E-paper")
                    } footer: {
                        Text(wave.text(for: picked.wrappedValue))
                    }
                }

                if app.current?.kind == .cloud {
                    Section {
                        if service.offersLanAccess(frame) {
                            NavigationLink {
                                LanAccessView(frameId: frameId)
                            } label: {
                                LabeledContent("Local network access", value: service.lanAccess(frame).map { $0 ? "on" : "off" } ?? "not reported")
                            }
                        }
                        if case .bool(let enabled)? = frame["service_settings_enabled"] {
                            Toggle("Scenes may use your API keys", isOn: Binding { enabled } set: { value in
                                Task { await setSwitch(frame, telemetry: false, value) }
                            })
                        }
                        if case .bool(let enabled)? = frame["telemetry_enabled"] {
                            Toggle("Send logs and metrics", isOn: Binding { enabled } set: { value in
                                Task { await setSwitch(frame, telemetry: true, value) }
                            })
                        }
                    } header: {
                        Text("Link to FrameOS Cloud")
                    } footer: {
                        Text("Changing what the frame sends restarts FrameOS on it.")
                    }
                }

                Section {
                    AsyncButton {
                        let changes = edits
                        await app.perform("Save") {
                            let outcome = try await service.saveSettings(frame, changes)
                            await MainActor.run { edits = [:] }
                            await app.reloadFrame(frameId)
                            return outcome
                        }
                    } label: {
                        Text(app.current?.kind == .backend ? "Save & deploy" : "Save").frame(maxWidth: .infinity).fontWeight(.semibold)
                    }
                    .disabled(edits.isEmpty)
                } footer: {
                    Text("Wiring, drivers, the network and the rest are in the web workspace.")
                }
            }
            .readableWidth()
            .navigationTitle("Settings")
            .inlineTitle()
        }
    }

    func setSwitch(_ frame: Frame, telemetry: Bool, _ value: Bool) async {
        guard let service = app.service else { return }
        await app.perform(telemetry ? "Logs and metrics" : "API keys") {
            try await service.setLinkSwitch(frame, telemetry: telemetry, enabled: value)
            await app.reloadFrame(frameId)
            return ActionOutcome(kind: .done, message: "Saved.")
        }
    }

    func current(_ key: String, _ frame: Frame) -> JSONValue? { edits[key] ?? frame[key].nonNullValue }

    func intBinding(_ key: String, _ frame: Frame, fallback: Int) -> Binding<Int> {
        Binding { current(key, frame)?.intValue ?? fallback } set: { edits[key] = .number(Double($0)) }
    }

    func doubleBinding(_ key: String, _ frame: Frame, fallback: Double) -> Binding<Double> {
        Binding { current(key, frame)?.doubleValue ?? fallback } set: { edits[key] = .number($0) }
    }

    func stringBinding(_ key: String, _ frame: Frame, fallback: String) -> Binding<String> {
        Binding { current(key, frame)?.stringValue ?? fallback } set: { edits[key] = .string($0) }
    }

    func boolBinding(_ key: String, _ frame: Frame, fallback: Bool) -> Binding<Bool> {
        Binding { current(key, frame)?.boolValue ?? fallback } set: { edits[key] = .bool($0) }
    }

    /// Edited under the cloud's name; a backend keeps it in device_config
    /// (SettingsService.saveSettings moves it there).
    func renderModeBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<RenderMode> {
        Binding { RenderOnServer.normalize(edits["render_mode"]) ?? service.renderMode(frame) } set: {
            edits["render_mode"] = .string($0.rawValue)
        }
    }

    func epaperWaveformBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<String> {
        Binding { edits["epaper_waveform"]?.stringValue ?? service.epaperWaveform(frame) } set: {
            edits["epaper_waveform"] = .string($0)
        }
    }

    /// The picked waveform's options, as text (SettingsService.saveSettings
    /// trims them, and leaves the stored ones when the panel's own is saved).
    func epaperWaveformOptionsBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<String> {
        Binding { edits["epaper_waveform_options"]?.stringValue ?? service.epaperWaveformOptions(frame) } set: {
            edits["epaper_waveform_options"] = .string($0)
        }
    }

    func cpuModeBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<String> {
        Binding { edits["cpu_mode"]?.stringValue ?? service.cpuMode(frame) } set: { edits["cpu_mode"] = .string($0) }
    }

    /// The frame's sound, edited under the cloud's names; a backend keeps them
    /// in device_config (SettingsService.saveSettings moves them there).
    func volumeBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<Double> {
        Binding { Double(edits["volume"]?.intValue ?? service.volume(frame)) } set: {
            edits["volume"] = .number($0.rounded())
        }
    }

    func mutedBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<Bool> {
        Binding { edits["muted"]?.boolValue ?? service.muted(frame) } set: { edits["muted"] = .bool($0) }
    }

    /// One kind's output in `sound_route`, the rest kept as it is (the route goes whole).
    func soundRouteBinding(_ kind: String, _ frame: Frame, _ service: FrameOSService) -> Binding<String> {
        Binding { kind == "media" ? outputRoute(frame, service).media : outputRoute(frame, service).feedback } set: { value in
            let outputs = outputRoute(frame, service)
            let inputs = inputRoute(frame, service)
            edits["sound_route"] = FrameSound.wholeRoute(
                media: kind == "media" ? value : outputs.media, feedback: kind == "feedback" ? value : outputs.feedback,
                record: inputs.record, voice: inputs.voice
            )
        }
    }

    /// One use's input in `sound_route`, the rest kept as it is.
    func inputRouteBinding(_ use: String, _ frame: Frame, _ service: FrameOSService) -> Binding<String> {
        Binding { use == "record" ? inputRoute(frame, service).record : inputRoute(frame, service).voice } set: { value in
            let outputs = outputRoute(frame, service)
            let inputs = inputRoute(frame, service)
            edits["sound_route"] = FrameSound.wholeRoute(
                media: outputs.media, feedback: outputs.feedback,
                record: use == "record" ? value : inputs.record, voice: use == "voice" ? value : inputs.voice
            )
        }
    }

    func outputRoute(_ frame: Frame, _ service: FrameOSService) -> (media: String, feedback: String) {
        edits["sound_route"].map { FrameSound.route($0) } ?? service.soundRoute(frame)
    }

    func inputRoute(_ frame: Frame, _ service: FrameOSService) -> (record: String, voice: String) {
        edits["sound_route"].map { FrameSound.inputRoute($0) } ?? service.inputRoute(frame)
    }

    /// The microphone's switch and gain, edited under the cloud's names like the volume.
    func microphoneOffBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<Bool> {
        Binding { edits["microphone_off"]?.boolValue ?? service.microphoneOff(frame) } set: { edits["microphone_off"] = .bool($0) }
    }

    func inputGainBinding(_ frame: Frame, _ service: FrameOSService) -> Binding<Double> {
        Binding { Double(edits["input_gain"]?.intValue ?? service.inputGain(frame)) } set: {
            edits["input_gain"] = .number($0.rounded())
        }
    }
}

extension Optional where Wrapped == JSONValue {
    var nonNullValue: JSONValue? {
        if case .some(let value) = self, !value.isNull { return value }
        return nil
    }
}

/// When the frame switches scenes by itself (`frame.schedule`).
struct ScheduleView: View {
    @Environment(AppModel.self) private var app
    let frameId: String
    let scenes: [InstalledScene]
    @State private var events: [ScheduleEvent] = []
    @State private var disabled = false
    @State private var loaded = false
    @State private var changed = false
    @State private var adding = false

    var body: some View {
        Form {
            Section {
                Toggle("Schedule on", isOn: Binding { !disabled } set: { disabled = !$0; changed = true })
            }
            Section {
                if events.isEmpty { Text("Nothing scheduled.").foregroundStyle(.secondary) }
                ForEach(rows, id: \.[0].id) { row in
                    let event = row[0]
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(String(format: "%02d:%02d", event.hour, event.minute)).font(.headline.monospacedDigit())
                            Text(ScheduleEvent.weekdayNames[safe: event.weekday] ?? "").foregroundStyle(.secondary)
                            Spacer()
                            Toggle("", isOn: Binding { !event.disabled } set: { set(row, on: $0) })
                                .labelsHidden()
                        }
                        Text(describe(row)).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .onDelete { offsets in
                    let gone = Set(offsets.flatMap { rows[$0].map(\.id) })
                    events.removeAll { gone.contains($0.id) }
                    changed = true
                }
                Button { adding = true } label: { Label("Add", systemImage: "plus") }
            } header: {
                Text("Events")
            } footer: {
                Text("Times are the frame's own time zone.")
            }
            Section {
                AsyncButton {
                    guard let service = app.service, let frame = app.frame(frameId) else { return }
                    let list = events, off = disabled
                    await app.perform("Save schedule") {
                        let outcome = try await service.saveSchedule(frame, events: list, disabled: off)
                        await app.reloadFrame(frameId)
                        await MainActor.run { changed = false }
                        return outcome
                    }
                } label: { Text("Save").frame(maxWidth: .infinity).fontWeight(.semibold) }
                .disabled(!changed)
            }
        }
        .readableWidth()
        .navigationTitle("Schedule")
        .inlineTitle()
        .onAppear {
            guard !loaded, let frame = app.frame(frameId), let service = app.service else { return }
            let schedule = service.schedule(frame)
            events = schedule.events
            disabled = schedule.disabled
            loaded = true
        }
        .sheet(isPresented: $adding) {
            AddScheduleEventSheet(scenes: scenes) { event in
                events.append(event)
                events.sort { ($0.hour, $0.minute) < ($1.hour, $1.minute) }
                changed = true
            }
        }
    }

    /// A loop is one row: its switch and its deletion are all its entries'.
    var rows: [[ScheduleEvent]] { ScheduleEvent.rows(events) }

    func set(_ row: [ScheduleEvent], on: Bool) {
        let ids = Set(row.map(\.id))
        for index in events.indices where ids.contains(events[index].id) { events[index].disabled = !on }
        changed = true
    }

    func describe(_ row: [ScheduleEvent]) -> String {
        let event = row[0]
        guard event.event == "setCurrentScene" else {
            return ButtonBindings.actionTitles[event.event] ?? event.event
        }
        let names = row.map { event in
            scenes.first { $0.id == event.sceneId || $0.storeSceneId == event.sceneId }?.name ?? event.sceneId ?? "a scene"
        }.joined(separator: ", ")
        return event.loop == nil ? "Show \(names)" : "Loop \(names), \(event.every / row.count) min each"
    }
}

struct AddScheduleEventSheet: View {
    @Environment(\.dismiss) private var dismiss
    let scenes: [InstalledScene]
    let add: (ScheduleEvent) -> Void
    @State private var time = Calendar.current.date(bySettingHour: 8, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var weekday = 0
    @State private var sceneId = ""

    var body: some View {
        NavigationStack {
            Form {
                DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                Picker("Days", selection: $weekday) {
                    ForEach(Array(ScheduleEvent.weekdayNames.enumerated()), id: \.offset) { index, name in
                        Text(name).tag(index)
                    }
                }
                Picker("Scene", selection: $sceneId) {
                    Text("Choose").tag("")
                    ForEach(scenes) { Text($0.name).tag($0.id) }
                }
            }
            .navigationTitle("Add to schedule")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add") {
                        let parts = Calendar.current.dateComponents([.hour, .minute], from: time)
                        add(ScheduleEvent.new(sceneId: sceneId, hour: parts.hour ?? 0, minute: parts.minute ?? 0, weekday: weekday))
                        dismiss()
                    }
                    .disabled(sceneId.isEmpty)
                }
            }
        }
    }
}

extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

/// The frame's own button map ("Button actions", the SPA's section of the
/// same name): one press of one button or one swipe, and what it does,
/// whatever scene shows. Rules the section did not write are kept.
struct ButtonMapView: View {
    @Environment(AppModel.self) private var app
    let frameId: String
    let scenes: [InstalledScene]
    @State private var bindings: [ButtonBinding] = []
    @State private var others: [JSONValue] = []
    @State private var usesPreset = true
    @State private var loaded = false
    @State private var changed = false
    @State private var adding = false

    var limit: Int {
        guard let service = app.service, let frame = app.frame(frameId) else { return 32 }
        return service.eventMapLimit(frame)
    }

    var body: some View {
        Form {
            Section {
                if usesPreset {
                    Text("This frame runs its board's own buttons. Add a row to set them here instead.")
                        .foregroundStyle(.secondary)
                }
                ForEach(bindings) { binding in
                    LabeledContent(ButtonBindings.gestureTitle(binding.gesture)) {
                        Text(ButtonBindings.actionTitle(binding) { id in scenes.first { $0.id == id }?.name })
                    }
                }
                .onDelete { bindings.remove(atOffsets: $0); changed = true }
                ForEach(Array(others.enumerated()), id: \.offset) { _, rule in
                    Text(ButtonBindings.describe(rule)).font(.callout).foregroundStyle(.secondary)
                }
                Button { adding = true } label: { Label("Add", systemImage: "plus") }
                    .disabled(bindings.count + others.count >= limit)
            } header: {
                Text("Buttons and swipes")
            } footer: {
                if bindings.count + others.count >= limit {
                    Text("This frame holds at most \(limit) rules.")
                } else {
                    Text("A bound press does its action whatever scene shows; the scene never hears it.")
                }
            }
            Section {
                AsyncButton {
                    guard let service = app.service, let frame = app.frame(frameId) else { return }
                    let rules = ButtonBindings.rules(bindings, others: others)
                    await app.perform("Save button actions") {
                        let outcome = try await service.saveEventMap(frame, rules: rules)
                        await app.reloadFrame(frameId)
                        await MainActor.run { changed = false; usesPreset = false }
                        return outcome
                    }
                } label: { Text(app.current?.kind == .backend ? "Save & deploy" : "Save").frame(maxWidth: .infinity).fontWeight(.semibold) }
                .disabled(!changed)
            }
        }
        .readableWidth()
        .navigationTitle("Button actions")
        .inlineTitle()
        .onAppear {
            guard !loaded, let frame = app.frame(frameId), let service = app.service else { return }
            if let rules = service.eventMap(frame) {
                let split = ButtonBindings.split(rules)
                bindings = split.bindings
                others = split.others
                usesPreset = false
            }
            loaded = true
        }
        .sheet(isPresented: $adding) {
            AddBindingSheet(
                scenes: scenes,
                voice: app.frame(frameId).map { Microphone.present($0, plane: app.current?.kind ?? .cloud) } ?? false,
                triple: app.frame(frameId).map { ButtonBindings.supportsTriplePress($0, cloud: app.current?.kind != .backend) } ?? false,
                motion: app.frame(frameId).map { Accelerometer.present($0) } ?? false,
                light: app.frame(frameId).map { Frontlight.present($0) } ?? false,
                sound: app.frame(frameId).map {
                    FrameSound.present($0, plane: app.current?.kind ?? .cloud)
                        && ButtonBindings.supportsVolumeActions($0, cloud: app.current?.kind != .backend)
                } ?? false,
                lockLook: app.frame(frameId).map { ButtonBindings.supportsLockScreenLook($0, cloud: app.current?.kind != .backend) } ?? false
            ) { binding in
                bindings.append(binding)
                changed = true
            }
        }
    }
}

struct AddBindingSheet: View {
    @Environment(\.dismiss) private var dismiss
    let scenes: [InstalledScene]
    let voice: Bool
    /// The frame's FrameOS makes a triple press (ButtonBindings.supportsTriplePress).
    let triple: Bool
    /// The frame has an accelerometer (Accelerometer.present): its motions are rows too.
    let motion: Bool
    /// The frame has a light of its own (Frontlight.present): a press may turn it off and on.
    let light: Bool
    /// The frame makes sounds (FrameSound.present) on a FrameOS that takes
    /// the volume commands: a press may turn it up, down, set it or mute it.
    let sound: Bool
    /// The frame's FrameOS shows a lock screen scene
    /// (ButtonBindings.supportsLockScreenLook).
    let lockLook: Bool
    let add: (ButtonBinding) -> Void
    /// What the row binds: 0 a button, 1 a swipe, 2 a motion of the frame.
    @State private var input = 0
    @State private var motionIndex = 0
    private var isSwipe: Bool { input == 1 }
    @State private var label = ""
    @State private var press = "longPress"
    @State private var edge = "left"
    @State private var kind = "nextScene"
    @State private var sceneId = ""
    /// A Screen lock's look (docs/buttons.md "The screen lock"): the scene a
    /// locked frame shows ("": the one it was locked on, faded). When the
    /// lock's marks show is not asked: they are drawn where a rule says its
    /// keys are, which only a preset's rule does, never one added here.
    @State private var lockScene = ""
    /// The volume a Set volume press sets.
    @State private var setVolume = Double(ButtonBindings.defaultSetVolume)
    /// The Show scene's settings set here, by field name (the SPA's row of
    /// the scene's public fields): a field left alone keeps the scene's own.
    @State private var settings: [String: JSONValue] = [:]

    var sceneFields: [SceneField] {
        guard kind == "showScene", let scene = scenes.first(where: { $0.id == sceneId }) else { return [] }
        return SceneForm.visiblePublicFields(scene.fields, [settings])
    }

    func setting(_ field: SceneField) -> Binding<JSONValue> {
        Binding { settings[field.name] ?? field.defaultValue ?? .null } set: { settings[field.name] = $0 }
    }

    /// The actions a row may do on this frame, in the order the SPA lists them.
    var actionKinds: [String] {
        var kinds = ButtonBindings.actionKinds
        if light { kinds.append("toggleLight") }
        if sound { kinds.append(contentsOf: ButtonBindings.soundActionKinds) }
        kinds.append("showScene")
        if voice { kinds.append("voiceChat") }
        return kinds
    }

    var canAdd: Bool {
        if input == 0 && label.trimmingCharacters(in: .whitespaces).isEmpty { return false }
        return !(kind == "showScene" && sceneId.isEmpty)
    }

    var body: some View {
        NavigationStack {
            Form {
                whenSection
                doSection
                fieldsSection
            }
            .onChange(of: sceneId) { _, _ in settings = [:] }
            .navigationTitle("Add")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add") { addBinding() }.disabled(!canAdd)
                }
            }
        }
    }

    private var whenSection: some View {
        Section("When") {
            Picker("Input", selection: $input) {
                Text("A button").tag(0)
                Text("A swipe").tag(1)
                if motion { Text("A motion").tag(2) }
            }
            .pickerStyle(.segmented)
            if input == 2 {
                motionPicker
            } else if isSwipe {
                swipePicker
            } else {
                buttonFields
            }
        }
    }

    private var motionPicker: some View {
        Picker("Motion", selection: $motionIndex) {
            ForEach(Array(ButtonBindings.motionGestures().enumerated()), id: \.offset) { index, gesture in
                Text(ButtonBindings.gestureTitle(gesture)).tag(index)
            }
        }
    }

    private var swipePicker: some View {
        Picker("Swipe", selection: $edge) {
            ForEach(ButtonBindings.screenEdges, id: \.self) { Text(ButtonBindings.gestureTitle(.edge($0))).tag($0) }
        }
    }

    @ViewBuilder
    private var buttonFields: some View {
        TextField("Button label, as the frame names it (LEFT, KEY1…)", text: $label).plainInput()
        Picker("Press", selection: $press) {
            Text("Press").tag("press")
            Text("Double press").tag("doublePress")
            if triple { Text("Triple press").tag("triplePress") }
            Text("Long press").tag("longPress")
        }
    }

    private var doSection: some View {
        Section("Do") {
            Picker("Action", selection: $kind) {
                ForEach(actionKinds, id: \.self) { action in
                    Text(ButtonBindings.actionTitles[action] ?? action).tag(action)
                }
            }
            if kind == "setVolume" {
                volumeSlider
            }
            if kind == "showScene" {
                scenePicker
            }
            if kind == "screenLock" && lockLook {
                lockScenePicker
            }
        }
    }

    private var volumeSlider: some View {
        LabeledContent("Volume") {
            HStack {
                Slider(value: $setVolume, in: 0...100, step: 5)
                Text("\(Int(setVolume))%").monospacedDigit().frame(minWidth: 44, alignment: .trailing)
            }
        }
    }

    private var scenePicker: some View {
        Picker("Scene", selection: $sceneId) {
            Text("Choose").tag("")
            ForEach(scenes) { Text($0.name).tag($0.id) }
        }
    }

    private var lockScenePicker: some View {
        Picker("Lock screen", selection: $lockScene) {
            Text("The scene it was locked on, faded").tag("")
            ForEach(scenes.filter { !$0.isLayout }) { Text($0.name).tag($0.id) }
        }
    }

    @ViewBuilder
    private var fieldsSection: some View {
        if !sceneFields.isEmpty {
            Section {
                ForEach(sceneFields) { field in
                    SceneFieldEditor(field: field, value: setting(field))
                }
                if !settings.isEmpty {
                    Button("Keep the scene's own values") { settings = [:] }
                }
            } header: {
                Text("Show it with")
            } footer: {
                Text("A field left alone keeps the scene's own value.")
            }
        }
    }

    private func addBinding() {
        let gesture: ButtonBinding.Gesture
        if input == 2 {
            gesture = ButtonBindings.motionGestures()[motionIndex]
        } else if isSwipe {
            gesture = .edge(edge)
        } else {
            gesture = .button(label: label.trimmingCharacters(in: .whitespaces), action: press)
        }
        let state = kind == "showScene" ? SceneForm.applyState(sceneFields, values: settings) : [:]
        let locks = kind == "screenLock" && lockLook
        let binding = ButtonBinding(gesture: gesture, kind: kind, sceneId: kind == "showScene" ? sceneId : nil, state: state,
                                    lockScene: locks && !lockScene.isEmpty ? lockScene : nil,
                                    volume: kind == "setVolume" ? Int(setVolume.rounded()) : nil)
        add(binding)
        dismiss()
    }
}

/// What the voice chat may do on this frame (four switches, all on by default).
struct VoicePermissionsView: View {
    @Environment(AppModel.self) private var app
    let frameId: String
    @State private var permissions = VoicePermissions()
    @State private var loaded = false

    var body: some View {
        Form {
            Section {
                ForEach(VoicePermissions.keys, id: \.self) { key in
                    Toggle(VoicePermissions.titles[key] ?? key, isOn: Binding {
                        permissions.values[key] ?? true
                    } set: { value in
                        permissions.values[key] = value
                        save()
                    })
                }
            } footer: {
                Text("Hold the frame's voice key and talk: these decide what the AI may do there.")
            }
        }
        .readableWidth()
        .navigationTitle("Voice chat")
        .inlineTitle()
        .onAppear {
            guard !loaded, let frame = app.frame(frameId), let kind = app.current?.kind else { return }
            permissions = VoicePermissions.of(frame, plane: kind)
            loaded = true
        }
    }

    func save() {
        guard let service = app.service, let frame = app.frame(frameId) else { return }
        let value = permissions
        Task {
            do {
                try await service.saveVoicePermissions(frame, value)
                await app.reloadFrame(frameId)
            } catch {
                app.show("Could not save: \(error.localizedDescription)", tone: .failure)
            }
        }
    }
}

/// Local network access on a cloud frame (docs/lan-access.md): on needs the
/// code the frame draws on its panel, off is free.
struct LanAccessView: View {
    @Environment(AppModel.self) private var app
    let frameId: String
    @State private var codeShown = false
    @State private var queued = false
    @State private var code = ""

    var body: some View {
        if let frame = app.frame(frameId), let service = app.service {
            let enabled = service.lanAccess(frame)
            Form {
                Section {
                    LabeledContent("Now", value: enabled.map { $0 ? "on" : "off" } ?? "not reported by this frame")
                } footer: {
                    Text("When it is on, scenes may reach your home network: Home Assistant, a NAS, anything at 192.168.x.x. Keep it off unless a scene needs it.")
                }
                if enabled == true {
                    Section {
                        AsyncButton(role: .destructive) {
                            await app.perform("Local network access") {
                                let outcome = try await service.setLanAccess(frame, enabled: false, code: nil)
                                await app.reloadFrame(frameId)
                                return outcome
                            }
                        } label: { Text("Turn off") }
                    }
                } else {
                    Section {
                        if !codeShown {
                            AsyncButton {
                                do {
                                    let shown = try await service.showLanAccessCode(frame)
                                    codeShown = true
                                    queued = !shown
                                } catch {
                                    app.show(error.localizedDescription, tone: .failure)
                                }
                            } label: { Text("Turn on") }
                        } else {
                            Text(queued ? "The frame shows a code when it next checks in." : "The frame shows a six-digit code now.")
                            TextField("Code from the frame", text: $code).codeInput().font(.title3.monospacedDigit())
                            AsyncButton {
                                await app.perform("Local network access") {
                                    let outcome = try await service.setLanAccess(frame, enabled: true, code: code)
                                    await app.reloadFrame(frameId)
                                    return outcome
                                }
                            } label: { Text("Confirm") }
                            .disabled(code.count < 6)
                        }
                    } footer: {
                        Text("Turning it on needs someone at the frame: it draws a code on its screen.")
                    }
                }
            }
            .readableWidth()
            .navigationTitle("Local network access")
            .inlineTitle()
        }
    }
}
