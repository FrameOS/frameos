import Foundation

/// What the voice chat may do on a frame (docs/voice-chat.md): the owner's
/// four switches, plane-side policy. The cloud keeps them in
/// `voice_permissions`, a backend in device_config (`voiceChangeSettings`, ...).
/// A copy of frontend/src/utils/voiceChat.ts; keys and defaults agree with
/// cloud/apps/auth-web/src/lib/voice-permissions.ts and backend/app/utils/voice_chat.py.
public struct VoicePermissions: Equatable, Sendable {
    public static let keys = ["change_settings", "use_scenes", "create_scenes", "use_albums"]
    static let deviceConfigKeys: [String: (camel: String, snake: String)] = [
        "change_settings": ("voiceChangeSettings", "voice_change_settings"),
        "use_scenes": ("voiceUseScenes", "voice_use_scenes"),
        "create_scenes": ("voiceCreateScenes", "voice_create_scenes"),
        "use_albums": ("voiceUseAlbums", "voice_use_albums"),
    ]
    public static let titles: [String: String] = [
        "change_settings": "Change settings",
        "use_scenes": "Use installed scenes",
        "create_scenes": "Create new scenes",
        "use_albums": "Access photo albums",
    ]

    public var values: [String: Bool]

    public init(values: [String: Bool] = [:]) {
        var all: [String: Bool] = [:]
        for key in Self.keys { all[key] = values[key] ?? true }
        self.values = all
    }

    public static func of(_ frame: Frame, plane: PlaneKind) -> VoicePermissions {
        var values: [String: Bool] = [:]
        switch plane {
        case .cloud:
            for key in keys {
                if case .bool(let value)? = frame["voice_permissions"]?[key] { values[key] = value }
            }
        case .backend:
            let config = frame.deviceConfig
            for key in keys {
                let names = deviceConfigKeys[key]!
                if case .bool(let value)? = config[names.camel].nonNull ?? config[names.snake].nonNull { values[key] = value }
            }
        }
        return VoicePermissions(values: values)
    }
}

/// Whether a frame has a microphone at all (frontend/src/utils/voiceChat.ts):
/// the voice controls are drawn only then. Both tables are pinned to the
/// backend's presets by backend/app/tasks/tests/test_microphone_presets.py.
public enum Microphone {
    static let presetPins: [String: (clk: Int, data: Int)] = [
        "seeed_reterminal_sticky": (19, 20),
        "seeed_reterminal_e1001": (42, 41),
        "seeed_reterminal_e1002": (42, 41),
        "seeed_reterminal_e1003": (42, 41),
        "elecrow_crowpanel_watch_2in01": (12, 11),
        "elecrow_crowpanel_advance_2in8": (9, 10),
    ]
    static let codecPresets: Set<String> = [
        "waveshare_esp32_s3_photopainter",
        "waveshare_esp32_s3_epaper_13_3e6",
        "waveshare_esp32_s3_rlcd_4_2",
        "waveshare_esp32_s3_touch_amoled_1_75",
        "waveshare_esp32_s3_touch_amoled_2_06",
        "espressif_esp_mosaico",
    ]

    public static func present(_ frame: Frame, plane: PlaneKind) -> Bool {
        switch plane {
        case .cloud:
            let hardware = frame.hardware
            let preset = hardware["hardwarePreset"]?.stringValue ?? ""
            if codecPresets.contains(preset) { return true }
            let board = presetPins[preset]
            let clk = frame["mic_clk_pin"]?.intValue ?? hardware["micClkPin"]?.intValue ?? board?.clk ?? -1
            let data = frame["mic_data_pin"]?.intValue ?? hardware["micDataPin"]?.intValue ?? board?.data ?? -1
            return clk >= 0 && data >= 0
        case .backend:
            guard frame.mode == "embedded" else { return false }
            let config = frame.deviceConfig
            let preset = frame["embedded"]?["hardwarePreset"]?.stringValue ?? config["hardwarePreset"]?.stringValue ?? ""
            if codecPresets.contains(preset) { return true }
            let board = presetPins[preset]
            let clk = (config["micClkPin"].nonNull ?? config["mic_clk_pin"].nonNull)?.intValue ?? board?.clk ?? -1
            let data = (config["micDataPin"].nonNull ?? config["mic_data_pin"].nonNull)?.intValue ?? board?.data ?? -1
            return clk >= 0 && data >= 0
        }
    }
}

/// A schedule entry (`frame.schedule.events`, both planes).
public struct ScheduleEvent: Identifiable, Hashable, Sendable {
    public var raw: [String: JSONValue]
    public init(raw: [String: JSONValue]) { self.raw = raw }

    public static func new(sceneId: String, hour: Int, minute: Int, weekday: Int) -> ScheduleEvent {
        ScheduleEvent(raw: [
            "id": .string(UUID().uuidString.lowercased()), "hour": .number(Double(hour)), "minute": .number(Double(minute)),
            "weekday": .number(Double(weekday)), "event": "setCurrentScene", "payload": ["sceneId": .string(sceneId)],
        ])
    }

    public var id: String { raw["id"]?.stringValue ?? "" }
    public var hour: Int { get { raw["hour"]?.intValue ?? 0 } set { raw["hour"] = .number(Double(newValue)) } }
    public var minute: Int { get { raw["minute"]?.intValue ?? 0 } set { raw["minute"] = .number(Double(newValue)) } }
    /// 0 every day, 1–7 Monday–Sunday, 8 weekdays, 9 weekends.
    public var weekday: Int { get { raw["weekday"]?.intValue ?? 0 } set { raw["weekday"] = .number(Double(newValue)) } }
    public var event: String { raw["event"]?.stringValue ?? "setCurrentScene" }
    public var sceneId: String? { raw["payload"]?["sceneId"]?.stringValue }
    public var disabled: Bool {
        get { raw["disabled"]?.boolValue ?? false }
        // removeValue, not `= nil`: JSONValue takes `nil` as a literal (JSON null).
        set { if newValue { raw["disabled"] = .bool(true) } else { raw.removeValue(forKey: "disabled") } }
    }

    /// Which entries are one loop, the whole round and this entry's place in it, in minutes (docs/schedule.md).
    public var loop: String? { raw["loop"]?.stringValue }
    public var every: Int { raw["every"]?.intValue ?? 0 }
    public var at: Int { raw["at"]?.intValue ?? 0 }

    /// The schedule as it is listed: an entry of its own, or a loop's entries together in their order.
    public static func rows(_ events: [ScheduleEvent]) -> [[ScheduleEvent]] {
        var rows: [[ScheduleEvent]] = []
        for event in events {
            if let loop = event.loop, let row = rows.firstIndex(where: { $0[0].loop == loop }) {
                rows[row].append(event)
            } else {
                rows.append([event])
            }
        }
        return rows.map { row in row.sorted { $0.at < $1.at } }
    }

    public static let weekdayNames = ["Every day", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
                                      "Sunday", "Weekdays", "Weekends"]
}

/// "Render scenes" as the settings offer it on one frame (the SPA's
/// RenderOnServerChoice, PowerSettingsFields.tsx). The words are the SPA's.
public struct RenderOnServerChoice: Sendable, Equatable {
    public var serverName: String
    /// What the scenes reach once they run there.
    public var reach: String
    /// Why it cannot be chosen yet (firmware too old), or nil.
    public var disabledReason: String?
    /// What choosing it costs, said under it once it is chosen.
    public var note: String?

    public init(serverName: String, reach: String, disabledReason: String? = nil, note: String? = nil) {
        self.serverName = serverName
        self.reach = reach
        self.disabledReason = disabledReason
        self.note = note
    }

    public var remoteLabel: String { "On \(serverName)" }

    public var explanation: String {
        "On the server, \(serverName) runs this frame's scenes and sends it the finished picture. The frame only wakes, "
            + "downloads the picture and refreshes the screen: no scene code, no image decoding and no data fetching on "
            + "the frame, so a battery lasts longer. When nothing changed, the frame skips the download and the refresh. "
            + "A sleeping frame's next picture is drawn just before it wakes. \(reach) The frame changes over at its next render."
    }
}

/// "Processor speed" as the settings offer it (PowerSettingsFields.tsx
/// CpuModeField): an ESP32's chip clock, or a Pi/Linux frame's CPU governor
/// (frameos/src/frameos/cpu_governor.nim).
public struct CpuModeChoice: Sendable, Equatable {
    public var disabledReason: String?
    /// What the frame says it runs at now (cloud `hardware.cpuMhz`).
    public var reportedMhz: Int?
    /// A Pi/Linux frame: the kernel's governor, set live, not the chip's clock.
    public var linux: Bool = false
    /// The governor a Linux frame reported running (cloud `hardware.cpuGovernor`).
    public var reportedGovernor: String? = nil
    /// When a Linux frame takes a change (live on the cloud, with the next deploy on a backend).
    public var appliedNote: String? = nil

    /// The ESP32's words; `choices` has the ones for this frame.
    public static let options: [(value: String, label: String)] = [
        ("auto", "Automatic (default)"),
        ("battery", "Battery: 160 MHz"),
        ("performance", "Performance: 240 MHz"),
    ]

    public static let linuxOptions: [(value: String, label: String)] = [
        ("auto", "Automatic (default): fast while busy"),
        ("battery", "Battery: always the lowest speed"),
        ("performance", "Performance: always the highest speed"),
    ]

    public static let explanation = "Battery runs the chip at 160 MHz, performance at 240 MHz, which renders about "
        + "a third faster. Automatic renders at 240 MHz. On Automatic and Battery the chip slows down while it "
        + "waits, for the screen to refresh or for the next tap. Performance keeps it at full speed all the time, "
        + "which costs battery life. Saving a change reboots the frame."

    public static let linuxExplanation = "How fast the processor runs. Automatic runs it at its highest speed while the "
        + "frame works (a render, a video, a scene switch) and at its lowest while it waits. Performance keeps it at its "
        + "highest speed: the quickest renders, for a little more power and heat. Battery keeps it at its lowest speed. "
        + "A Raspberry Pi frame on mains power is best on Automatic or Performance."

    public var choices: [(value: String, label: String)] { linux ? Self.linuxOptions : Self.options }

    public var text: String {
        linux ? Self.linuxExplanation + " " + (appliedNote ?? "Applied without a restart.") : Self.explanation
    }

    /// What the frame last said it runs at, in words; nil when it said nothing.
    public var reported: String? {
        if !linux { return reportedMhz.map { "Running at \($0) MHz now." } }
        let parts = [reportedMhz.map { "\($0) MHz" }, reportedGovernor.map { "the \($0) governor" }].compactMap { $0 }
        return parts.isEmpty ? nil : "Last reported: " + parts.joined(separator: ", ") + "."
    }

    public static func == (lhs: CpuModeChoice, rhs: CpuModeChoice) -> Bool {
        lhs.disabledReason == rhs.disabledReason && lhs.reportedMhz == rhs.reportedMhz && lhs.linux == rhs.linux
            && lhs.reportedGovernor == rhs.reportedGovernor && lhs.appliedNote == rhs.appliedNote
    }
}

/// "Waveform" for a frame whose panel offers an experimental one
/// (docs/epaper-waveforms.md; the SPA's EpaperWaveformField). Stock is the
/// panel's own; a picked one says what it does, its warning and whose work
/// it is.
public struct EpaperWaveformChoice: Sendable, Equatable {
    public var options: [EpaperWaveform]
    public var disabledReason: String?
    /// When the frame takes a change.
    public var appliedNote: String

    public static let explanation = "How the panel moves its ink. Stock is what its maker wrote; the others are "
        + "experimental. Also set on the frame itself, on its settings page."

    /// The footer under the picker for the waveform `id`.
    public func text(for id: String) -> String {
        if let disabledReason { return disabledReason }
        let wave = EpaperWaveforms.waveform(id)
        if wave.isStock { return Self.explanation + " " + wave.summary }
        return [wave.summary, wave.warning, wave.creditLine, appliedNote].joined(separator: " ")
    }
}

extension FrameOSService {
    /// The settings the app edits for this frame, by wire name. On the cloud
    /// it is what the contract lets this frame's profile and firmware take;
    /// on a backend every one of them (the backend validates the rest).
    public func editableSettings(_ frame: Frame) -> Set<String> {
        // No "interval": a frame renders on its scene's own refresh interval.
        let common: Set<String> = ["rotate", "scaling_mode", "render_scale", "timezone", "frame_settings_on_screen",
                                   "debug", "flip", "deep_sleep", "deep_sleep_on_battery", "wake_check_seconds"]
        switch kind {
        case .cloud:
            return common.intersection(CloudSettingsContract.shared.keys(for: frame))
        case .backend:
            // A backend keeps an ESP32's power settings in device_config
            // (edited in the web workspace), and flip is a Linux setting.
            let keys = common.subtracting(["deep_sleep", "deep_sleep_on_battery", "wake_check_seconds"])
            return frame.isEmbedded ? keys.subtracting(["flip"]) : keys
        }
    }

    /// Save settings and send them to the frame. Cloud: `POST …/settings`
    /// (queued as `set_settings`). Backend: `POST /api/frames/{id}` then a
    /// deploy ("Deploy settings").
    public func saveSettings(_ frame: Frame, _ changes: [String: JSONValue]) async throws -> ActionOutcome {
        guard let body = settingsBody(frame, changes) else { return ActionOutcome(kind: .done, message: "Nothing changed.") }
        switch kind {
        case .cloud:
            let answer = try await client.call("POST", Self.framePath(frame.id, "/settings"), body: .json(.object(body)))
            return ActionOutcome.from(answer, queuedMessage: "Saved. The frame takes the settings when it next checks in.")
        case .backend:
            try await client.call("POST", Self.framePath(frame.id), body: .json(.object(body)))
            // Where the scenes run and the processor speed live in an
            // ESP32's device_config, which the board reads on its next
            // settings poll (the SPA's setEmbeddedPowerSettings): no deploy
            // for those alone. A Pi takes its processor speed
            // (device_config.cpuMode) in frame.json, with a deploy.
            if frame.isEmbedded && body.keys.allSatisfy({ $0 == "device_config" }) {
                return ActionOutcome(kind: .done, message: "Saved. The frame takes it on its next settings poll.")
            }
            return try await deploy(frame)
        }
    }

    /// What a save posts for `changes`, or nil when nothing is left to save.
    /// Cloud: `{settings}`. Backend: the frame's own columns, with its
    /// device_config when a setting kept there changed.
    func settingsBody(_ frame: Frame, _ changes: [String: JSONValue]) -> [String: JSONValue]? {
        var changes = changes
        if kind == .cloud, changes["timezone"] == .string("") {
            // The contract wants a zone (minLen 1): no zone is not a setting.
            changes.removeValue(forKey: "timezone")
        }
        if let text = changes["epaper_waveform_options"] {
            // The frame alone reads the options: here they are text, trimmed
            // and held to their length. They are the picked waveform's, so a
            // save that leaves the panel's own keeps what is stored.
            let picked = changes["epaper_waveform"]?.stringValueIfString ?? epaperWaveform(frame)
            if EpaperWaveforms.waveform(picked).isStock {
                changes.removeValue(forKey: "epaper_waveform_options")
            } else {
                changes["epaper_waveform_options"] = .string(EpaperWaveforms.optionsText(text.stringValueIfString))
            }
        }
        if changes.isEmpty { return nil }
        switch kind {
        case .cloud:
            return ["settings": .object(changes)]
        case .backend:
            var body = changes
            var config = frame.deviceConfig
            var deviceConfigChanged = false
            for (key, camel) in Self.deviceConfigSettings {
                guard let value = body.removeValue(forKey: key) else { continue }
                // The snake_case twin is what a USB provisioning writes; the
                // device would keep reading a stale copy it checks first.
                config.removeValue(forKey: key)
                config[camel] = value
                deviceConfigChanged = true
            }
            if deviceConfigChanged { body["device_config"] = .object(config) }
            return body
        }
    }

    /// Settings the app edits by their cloud name that a backend keeps in an
    /// ESP32's device_config, under the camelCase name (`cpu_mode` and the
    /// waveform a Pi's too: app/utils/cpu_mode.py, docs/epaper-waveforms.md).
    static let deviceConfigSettings: [(String, String)] = [
        ("render_mode", "renderMode"), ("cpu_mode", "cpuMode"), ("epaper_waveform", "epaperWaveform"),
        ("epaper_waveform_options", "epaperWaveformOptions"),
        // The frame's sound (docs/audio.md): a Pi's frame.json deviceConfig, an ESP32's settings poll.
        ("volume", "volume"), ("muted", "muted"), ("sound_route", "soundRoute"),
        // The microphone's switch and gain (docs/audio.md "Inputs"), the same two ways.
        ("microphone_off", "microphoneOff"), ("input_gain", "inputGain"),
    ]

    // MARK: where the scenes run, and the processor speed (Settings, Power)

    /// "Render scenes" for this frame (the SPA's RenderScenesField, offered
    /// where frameSettingsContext.tsx offers it), or nil where it is not:
    /// on the cloud an ESP32 that can render itself (a C3 is rendered by the
    /// cloud anyway), gated on the firmware that takes `render_mode`; on a
    /// backend an embedded ESP32 that is not a thin client.
    public func renderOnServerChoice(_ frame: Frame) -> RenderOnServerChoice? {
        switch kind {
        case .cloud:
            guard CloudSettingsContract.profile(for: frame) == "esp32",
                  RenderOnServer.canRenderItself(hardware: frame.raw["hardware"]?.objectValue)
            else { return nil }
            let contract = CloudSettingsContract.shared
            let supported = contract.keys(for: frame).contains("render_mode")
            let since = contract.since("render_mode", profile: "esp32") ?? ""
            return RenderOnServerChoice(
                serverName: "FrameOS Cloud",
                reach: "Scenes then fetch their data from FrameOS Cloud, which reaches public addresses only, not your network.",
                disabledReason: supported ? nil : "Rendering on the server needs FrameOS \(since) or newer on the frame.",
                note: "Counts as one of your plan's cloud-rendered frames (Settings, Usage), and the cloud draws it no more often than your plan's minimum interval."
            )
        case .backend:
            guard frame.mode == "embedded", RenderOnServer.backendOffers(platform: embeddedPlatform(frame)) else { return nil }
            return RenderOnServerChoice(
                serverName: "the backend",
                reach: "Scenes then fetch their data from the backend, so they reach what it reaches: your network, a VPN."
            )
        }
    }

    /// Where the frame's scenes run now: the owner's setting, else (cloud)
    /// what the device reports running with.
    public func renderMode(_ frame: Frame) -> RenderMode {
        switch kind {
        case .cloud:
            return RenderOnServer.cloudMode(renderMode: frame["render_mode"], hardware: frame.raw["hardware"]?.objectValue)
        case .backend:
            return RenderOnServer.backendMode(deviceConfig: frame["device_config"], embedded: frame["embedded"])
        }
    }

    /// "Processor speed" for this frame (the SPA's CpuModeField), or nil:
    /// every cloud frame but a virtual one, gated on the firmware that takes
    /// `cpu_mode` on its profile (an ESP32's clock from 2026.11.7, a Pi's
    /// governor later); on a backend an embedded board with the ESP32 power
    /// profile, and every Pi/Linux frame.
    public func cpuModeChoice(_ frame: Frame) -> CpuModeChoice? {
        switch kind {
        case .cloud:
            let profile = CloudSettingsContract.profile(for: frame)
            if profile != "esp32" && frame.hardware["platform"]?.stringValue == "virtual" { return nil }
            let contract = CloudSettingsContract.shared
            // A Pico's clock is its firmware's: its profile has no such key.
            guard contract.takes("cpu_mode", frame: frame) else { return nil }
            let since = contract.since("cpu_mode", profile: profile) ?? ""
            return CpuModeChoice(
                disabledReason: contract.keys(for: frame).contains("cpu_mode")
                    ? nil : "The processor speed needs FrameOS \(since) or newer on the frame.",
                reportedMhz: frame.hardware["cpuMhz"]?.intValue,
                linux: profile != "esp32",
                reportedGovernor: profile != "esp32" ? frame.hardware["cpuGovernor"]?.stringValue : nil,
                appliedNote: profile != "esp32" ? "Applied without a restart." : nil
            )
        case .backend:
            if frame.mode != "embedded" {
                return CpuModeChoice(disabledReason: nil, reportedMhz: nil, linux: true,
                                     appliedNote: "The frame takes it with the next deploy, without a restart.")
            }
            guard RenderOnServer.backendPowerProfile(platform: embeddedPlatform(frame)) == "esp32" else { return nil }
            return CpuModeChoice(disabledReason: nil, reportedMhz: nil)
        }
    }

    /// The processor speed the frame is set to (cloud: else what it reports), `auto` by default.
    public func cpuMode(_ frame: Frame) -> String {
        let value: JSONValue?
        switch kind {
        case .cloud: value = frame["cpu_mode"].nonNull ?? frame.hardware["cpuMode"]
        case .backend: value = frame.deviceConfig["cpuMode"].nonNull ?? frame.deviceConfig["cpu_mode"]
        }
        let mode = value?.stringValueIfString ?? "auto"
        return CpuModeChoice.options.contains { $0.value == mode } ? mode : "auto"
    }

    // MARK: the frame's sound (Settings, Sound; docs/audio.md)

    /// "Sound" for this frame (the SPA's SoundSection), or nil where it makes
    /// none (FrameSound.present). Cloud: gated on the firmware that takes
    /// `volume`; where each kind of sound goes on a Linux frame alone.
    public func soundChoice(_ frame: Frame) -> SoundChoice? {
        guard FrameSound.present(frame, plane: kind) else { return nil }
        switch kind {
        case .cloud:
            let contract = CloudSettingsContract.shared
            let profile = CloudSettingsContract.profile(for: frame)
            let since = contract.since("volume", profile: profile) ?? ""
            return SoundChoice(
                disabledReason: contract.keys(for: frame).contains("volume")
                    ? nil : "The volume needs FrameOS \(since) or newer on the frame.",
                linux: profile != "esp32", outputs: FrameSound.outputs(frame), appliedNote: "Applies without a restart."
            )
        case .backend:
            let linux = frame.mode != "embedded"
            return SoundChoice(
                disabledReason: nil, linux: linux, outputs: FrameSound.outputs(frame),
                appliedNote: linux ? "The frame takes it with the next deploy, without a restart."
                    : "The frame takes it at its next settings check, without a restart."
            )
        }
    }

    /// The frame's volume, 0...100 (cloud: else what it reports), 100 by default.
    public func volume(_ frame: Frame) -> Int {
        switch kind {
        case .cloud: return FrameSound.volume(frame["volume"].nonNull ?? frame.hardware["volume"])
        case .backend: return FrameSound.volume(frame.deviceConfig["volume"])
        }
    }

    /// Whether the frame is muted (cloud: else what it reports).
    public func muted(_ frame: Frame) -> Bool {
        switch kind {
        case .cloud: return (frame["muted"].nonNull ?? frame.hardware["muted"]) == .bool(true)
        case .backend: return frame.deviceConfig["muted"] == .bool(true)
        }
    }

    /// Where each kind of sound goes, an output id each ("" automatic).
    public func soundRoute(_ frame: Frame) -> (media: String, feedback: String) {
        FrameSound.route(soundRouteValue(frame))
    }

    /// The input a recording and the voice chat hear, an input id each ("" automatic).
    public func inputRoute(_ frame: Frame) -> (record: String, voice: String) {
        FrameSound.inputRoute(soundRouteValue(frame))
    }

    func soundRouteValue(_ frame: Frame) -> JSONValue? {
        switch kind {
        case .cloud: return frame["sound_route"].nonNull ?? frame.hardware["soundRoute"]
        case .backend: return frame.deviceConfig["soundRoute"].nonNull ?? frame.deviceConfig["sound_route"]
        }
    }

    // MARK: the microphone (Settings, Sound; docs/audio.md "Inputs")

    /// The microphone for this frame (the SPA's MicrophoneFields), or nil
    /// where it hears nothing (FrameSound.hears). Cloud: gated on the
    /// firmware that takes `microphone_off`; which input hears on a Linux
    /// frame alone.
    public func microphoneChoice(_ frame: Frame) -> MicrophoneChoice? {
        guard FrameSound.hears(frame, plane: kind) else { return nil }
        switch kind {
        case .cloud:
            let contract = CloudSettingsContract.shared
            let profile = CloudSettingsContract.profile(for: frame)
            let since = contract.since("microphone_off", profile: profile) ?? ""
            return MicrophoneChoice(
                disabledReason: contract.keys(for: frame).contains("microphone_off")
                    ? nil : "The microphone's settings need FrameOS \(since) or newer on the frame.",
                linux: profile != "esp32", inputs: FrameSound.inputs(frame), appliedNote: "Applies without a restart."
            )
        case .backend:
            let linux = frame.mode != "embedded"
            return MicrophoneChoice(
                disabledReason: nil, linux: linux, inputs: FrameSound.inputs(frame),
                appliedNote: linux ? "The frame takes it with the next deploy, without a restart."
                    : "The frame takes it at its next settings check, without a restart."
            )
        }
    }

    /// Whether every microphone is off (cloud: else what the frame reports).
    public func microphoneOff(_ frame: Frame) -> Bool {
        switch kind {
        case .cloud: return (frame["microphone_off"].nonNull ?? frame.hardware["microphoneOff"]) == .bool(true)
        case .backend:
            return (frame.deviceConfig["microphoneOff"].nonNull ?? frame.deviceConfig["microphone_off"]) == .bool(true)
        }
    }

    /// The microphone's gain in dB, -12...24 (cloud: else what the frame reports), 0 by default.
    public func inputGain(_ frame: Frame) -> Int {
        switch kind {
        case .cloud: return FrameSound.gain(frame["input_gain"].nonNull ?? frame.hardware["inputGain"])
        case .backend: return FrameSound.gain(frame.deviceConfig["inputGain"].nonNull ?? frame.deviceConfig["input_gain"])
        }
    }

    /// "Waveform" for this frame (the SPA's EpaperWaveformField), or nil: only
    /// a panel the table lists (a Pi's `device`, an ESP32's reported `panel`)
    /// offers more than its own. Cloud: gated on the firmware that takes
    /// `epaper_waveform`.
    public func epaperWaveformChoice(_ frame: Frame) -> EpaperWaveformChoice? {
        let hardwareDevice = kind == .cloud ? frame.hardware["device"]?.stringValueIfString : nil
        let options = EpaperWaveforms.offered(by: [frame.device, frame.hardware["panel"]?.stringValueIfString, hardwareDevice])
        guard options.count > 1, frame.hardware["platform"]?.stringValue != "virtual" else { return nil }
        switch kind {
        case .cloud:
            let contract = CloudSettingsContract.shared
            // A Pico drives its panel with the maker's waveform alone.
            guard contract.takes("epaper_waveform", frame: frame) else { return nil }
            let profile = CloudSettingsContract.profile(for: frame)
            let since = contract.since("epaper_waveform", profile: profile) ?? ""
            return EpaperWaveformChoice(
                options: options,
                disabledReason: contract.keys(for: frame).contains("epaper_waveform")
                    ? nil : "Experimental waveforms need FrameOS \(since) or newer on the frame.",
                appliedNote: "Saving restarts the frame."
            )
        case .backend:
            return EpaperWaveformChoice(
                options: options,
                disabledReason: nil,
                appliedNote: frame.isEmbedded
                    ? "The frame takes it at its next settings check (FrameOS 2026.12.6 or newer) and restarts."
                    : "The frame takes it with the next deploy (FrameOS 2026.12.6 or newer)."
            )
        }
    }

    /// The waveform the frame is set to: on the cloud else what it reports, on
    /// a backend (told of a choice alone) else its panel's default.
    public func epaperWaveform(_ frame: Frame) -> String {
        let value: JSONValue?
        switch kind {
        case .cloud: value = frame["epaper_waveform"].nonNull ?? frame.hardware["epaperWaveform"]
        case .backend: value = frame.deviceConfig["epaperWaveform"].nonNull ?? frame.deviceConfig["epaper_waveform"].nonNull
        }
        if kind == .backend, value == nil {
            return EpaperWaveforms.defaultWaveform(for: [frame.device, frame.hardware["panel"]?.stringValueIfString]).id
        }
        return EpaperWaveforms.waveform(value?.stringValueIfString).id
    }

    /// The waveform's options the frame is set to (cloud: else what it
    /// reports), as text: "" for the waveform's own values.
    public func epaperWaveformOptions(_ frame: Frame) -> String {
        let value: JSONValue?
        switch kind {
        case .cloud: value = frame["epaper_waveform_options"].nonNull ?? frame.hardware["epaperWaveformOptions"]
        case .backend:
            value = frame.deviceConfig["epaperWaveformOptions"].nonNull ?? frame.deviceConfig["epaper_waveform_options"]
        }
        return EpaperWaveforms.optionsText(value?.stringValueIfString)
    }

    func embeddedPlatform(_ frame: Frame) -> String? {
        frame["embedded"]?["platform"]?.stringValueIfString
    }

    // MARK: what a frame's page offers

    /// Whether the frame keeps a schedule a plane can set: every frame but a
    /// cloud one whose device serves no `set_schedule` (a Pico).
    public func offersSchedule(_ frame: Frame) -> Bool {
        kind != .cloud || CloudSettingsContract.shared.serves("set_schedule", frame: frame)
    }

    /// Whether the frame has files a plane can list: every frame but a cloud
    /// one whose device serves no `assets_list` (a Pico has no storage).
    public func offersFiles(_ frame: Frame) -> Bool {
        kind != .cloud || CloudSettingsContract.shared.serves("assets_list", frame: frame)
    }

    /// Whether the screen can be turned on and off from here: a Linux frame
    /// (`set_display_power`; the `turnOn` / `turnOff` events on a backend).
    public func offersDisplayPower(_ frame: Frame) -> Bool {
        if frame.isEmbedded { return false }
        return kind != .cloud || CloudSettingsContract.shared.serves("set_display_power", frame: frame)
    }

    /// Whether the frame can be asked for a metrics sample now (`get_metrics`).
    /// A Pico sends one each time it checks in and answers no such ask.
    public func offersFreshMetrics(_ frame: Frame) -> Bool {
        kind != .cloud || CloudSettingsContract.shared.serves("get_metrics", frame: frame)
    }

    /// What the Metrics page says where there is nothing to ask for (the
    /// SPA's words under its disabled Request button); nil where there is.
    public func freshMetricsNote(_ frame: Frame) -> String? {
        if offersFreshMetrics(frame) { return nil }
        return frame.isPico
            ? "A Pico sends a metrics sample by itself each time it checks in. There is nothing to request."
            : "This frame sends its metrics by itself. There is nothing to request."
    }

    /// Whether Local network access is this frame's to switch: a cloud frame
    /// that runs its own scenes (docs/lan-access.md). The cloud draws a
    /// Pico's, and reaches public addresses only.
    public func offersLanAccess(_ frame: Frame) -> Bool {
        kind == .cloud && CloudSettingsContract.shared.serves("lan_access_set", frame: frame)
    }

    /// Why this frame's page is shorter than another's, in words; nil when it
    /// is not. A Pico on FrameOS Cloud: the cloud draws its scenes, and it
    /// serves a handful of verbs (the contract's `pico` profile). The words
    /// are the SPA's reasons (workspaceSurfaces.ts picoCapabilityDisabledReasons).
    public func thinClientNote(_ frame: Frame) -> String? {
        guard kind == .cloud, CloudSettingsContract.profile(for: frame) == "pico" else { return nil }
        return "FrameOS Cloud draws this frame's scenes. A Pico has no schedule yet and keeps no files. "
            + "It cannot update itself: copy its new firmware onto the board from the web workspace."
    }

    public func schedule(_ frame: Frame) -> (events: [ScheduleEvent], disabled: Bool) {
        let schedule = frame["schedule"]
        let events = (schedule?["events"]?.arrayValue ?? []).compactMap { $0.objectValue }.map(ScheduleEvent.init)
        return (events, schedule?["disabled"]?.boolValue ?? false)
    }

    public func saveSchedule(_ frame: Frame, events: [ScheduleEvent], disabled: Bool) async throws -> ActionOutcome {
        var schedule: [String: JSONValue] = ["events": .array(events.map { .object($0.raw) })]
        if disabled { schedule["disabled"] = true }
        switch kind {
        case .cloud:
            let offset = TimeZone(identifier: frame["timezone"]?.stringValue ?? "")?.secondsFromGMT() ?? TimeZone.current.secondsFromGMT()
            let answer = try await client.call("POST", Self.framePath(frame.id, "/schedule"), body: .json([
                "schedule": .object(schedule), "utcOffsetMinutes": .number(Double(offset / 60)),
            ]))
            return ActionOutcome.from(answer, queuedMessage: "Saved. The frame takes the schedule when it next checks in.")
        case .backend:
            try await client.call("POST", Self.framePath(frame.id), body: .json(["schedule": .object(schedule)]))
            return try await deploy(frame)
        }
    }

    /// The frame's own button map, or nil when it runs its board's preset
    /// (read with ButtonBindings.split).
    public func eventMap(_ frame: Frame) -> [JSONValue]? {
        frame["event_map"]?.arrayValue
    }

    /// How many rules the frame's button map holds: an ESP32 keeps it in a
    /// 1 KB slot (the contract's esp32 rule, maxItems 12; eight on firmware
    /// before the triple press, which the cloud keeps to), the rest 32.
    public func eventMapLimit(_ frame: Frame) -> Int {
        let contract = CloudSettingsContract.shared
        let profile = CloudSettingsContract.profile(for: frame)
        let limit = contract.maxItems("event_map", profile: profile) ?? 32
        if profile == "esp32" && !ButtonBindings.supportsTriplePress(frame, cloud: kind == .cloud) {
            return min(limit, 8)
        }
        return limit
    }

    /// Replace the frame's button map. An empty list is a choice and stays
    /// empty (no buttons do anything frame-wide).
    public func saveEventMap(_ frame: Frame, rules: [JSONValue]) async throws -> ActionOutcome {
        try await saveSettings(frame, ["event_map": .array(rules)])
    }

    public func saveVoicePermissions(_ frame: Frame, _ permissions: VoicePermissions) async throws {
        switch kind {
        case .cloud:
            var body: [String: JSONValue] = [:]
            for (key, value) in permissions.values { body[key] = .bool(value) }
            try await client.call("POST", Self.framePath(frame.id, "/voice/permissions"), body: .json(.object(body)))
        case .backend:
            var config = frame.deviceConfig
            for (key, value) in permissions.values {
                guard let names = VoicePermissions.deviceConfigKeys[key] else { continue }
                config[names.snake] = nil
                config[names.camel] = .bool(value)
            }
            // Plane-side policy: saved on the backend, never deployed.
            try await client.call("POST", Self.framePath(frame.id), body: .json(["device_config": .object(config)]))
        }
    }

    // MARK: account

    /// The account's API keys (masked), by group (`/api/settings`, both planes).
    public func serviceSettings() async throws -> [String: JSONValue] {
        try await client.get("/api/settings").objectValue ?? [:]
    }

    /// Save one group of API keys. A masked value posted back keeps the stored key.
    public func saveServiceSettings(group: String, values: [String: JSONValue]) async throws {
        try await client.call("POST", "/api/settings", body: .json([group: .object(values)]))
    }

    /// Who is signed in, and (cloud) the plan and quotas.
    public func accountSummary() async throws -> JSONValue {
        switch kind {
        case .cloud: return try await client.get("/api/account/usage")
        case .backend: return try await client.get("/api/user")
        }
    }
}

extension FrameOSService {
    /// Whether the cloud account has a password: deleting it asks for that;
    /// one without (Google, passkeys) confirms it is you and types its email.
    public func cloudAccountHasPassword() async throws -> Bool {
        try await client.get("/api/account/security")["has_password"]?.boolValue ?? false
    }

    /// `POST /api/account/delete`: the cloud erases the account with its
    /// frames' links, scenes, photos and keys (a paid plan is cancelled
    /// first). App Store guideline 5.1.1(v): deletion is in the app.
    public func deleteCloudAccount(password: String?, confirmEmail: String) async throws {
        var body: [String: JSONValue] = ["confirmEmail": .string(confirmEmail)]
        if let password, !password.isEmpty { body["password"] = .string(password) }
        try await client.call("POST", "/api/account/delete", body: .json(.object(body)))
    }

    /// `POST /api/store/scenes/{id}/report {reason}`: the store's report
    /// queue (App Store guideline 1.2, content other people made).
    public func reportStoreScene(_ storeSceneId: String, reason: String) async throws {
        try await client.call("POST", "/api/store/scenes/\(ApiPaths.segment(storeSceneId))/report",
                              body: .json(["reason": .string(reason)]))
    }
}
