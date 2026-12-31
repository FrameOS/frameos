import Foundation

/// How a frame gets a newer FrameOS from its control plane, whether one is
/// waiting, and whether one is on its way. A port of the SPA's
/// `fleetUpdateVerbForFrame`, `fleetUpdateInFlight` and `updateAllTitle`
/// (frontend/src/scenes/workspace/fleetUpdateLogic.ts) and
/// `pendingFrameosUpgrade` (scenes/frame/frameLogic.ts); both replay
/// docs/frame-update-fixtures.json.
public enum FrameUpdate {
    public enum Verb: String, Sendable {
        /// The cloud's `notify_update_available`: the frame fetches the release when it next checks in.
        case cloudNotify
        /// A backend's ESP32 with two app slots: the signed release, over the air.
        case embeddedOta
        /// A card the backend reaches through its admin login alone: it updates itself.
        case deviceUpgrade
        /// A Pi the backend has a shell on: a full deploy, with the FrameOS the backend was built with.
        case fullDeploy
    }

    /// The version a frame runs and the one waiting for it.
    public struct Pending: Equatable, Sendable {
        public var from: String
        public var to: String
    }

    /// The verb that updates this frame from here; nil when none does (a
    /// virtual or Android frame, a Pico, a board with one app slot, a cloud
    /// frame a backend lists).
    public static func verb(_ frame: Frame, plane: PlaneKind) -> Verb? {
        // A new FrameOS on an Android frame is a new APK, installed on the device.
        if displayDevice(frame) == "android.frame" { return nil }
        if plane == .cloud {
            // A cloud Pico serves no notify_update_available: its firmware is
            // a .uf2 copied onto the board.
            if frame.hardware["platform"]?.stringValueIfString == "virtual" { return nil }
            return CloudSettingsContract.shared.serves("notify_update_available", frame: frame) ? .cloudNotify : nil
        }
        if frame.managedBy == "cloud" { return nil }
        let mode = frame.mode ?? "rpios"
        if mode == "embedded" {
            let platform = frame["embedded"]?["platform"]?.stringValueIfString ?? ""
            return platform != "virtual" && !platform.hasPrefix("pico") && otaSupported(frame) ? .embeddedOta : nil
        }
        return mode == "buildroot" && adminLoginIsOnlyAccess(frame) ? .deviceUpgrade : .fullDeploy
    }

    /// An update asked for that has not settled: never ask again on top of it.
    public static func inFlight(_ frame: Frame, now: Double = FrameTime.nowMs()) -> Bool {
        FrameStatus.upgradeIsQueued(frame)
            || FrameStatus.firmwareUpdate(frame, now: now)?.kind == .running
            || DeployProgress.isRunning(frame, now: now)
            || FrameStatus.statusesWithSpinner.contains(frame.status)
    }

    /// The FrameOS a frame runs, as its plane knows it: what the device told
    /// the cloud, what a backend last deployed (or the device told it since).
    public static func runningVersion(_ frame: Frame, plane: PlaneKind) -> String? {
        if plane == .cloud || frame.managedBy == "cloud" { return bare(frame.frameosVersion) }
        return release(frame["last_successful_deploy"]?["frameos_version"])
    }

    /// The FrameOS a frame is behind on, or nil. `target` is the newest
    /// release on the cloud, and the version the backend was built with on a
    /// backend: that is what its frames are deployed with. A frame whose
    /// version nobody knows is an install, not an update.
    public static func pending(_ frame: Frame, plane: PlaneKind, target: String?) -> Pending? {
        guard frame["archived"]?.boolValue != true, let from = runningVersion(frame, plane: plane) else { return nil }
        if plane == .cloud {
            guard let to = bare(target), to != from else { return nil }
            return Pending(from: from, to: to)
        }
        guard frame.managedBy != "cloud", let to = release(target.map(JSONValue.string)), to != from else { return nil }
        // What is no release number (a build of one's own) is behind; a newer one is not.
        guard let running = UpgradeStops.normalize(from) else { return Pending(from: from, to: to) }
        guard let offered = UpgradeStops.normalize(to), UpgradeStops.compare(running, offered) < 0 else { return nil }
        return Pending(from: from, to: to)
    }

    /// The active frames "Update all" asks: behind, updatable from here, and
    /// with nothing on its way.
    public static func needing(_ frames: [Frame], plane: PlaneKind, target: String?,
                               now: Double = FrameTime.nowMs()) -> [Frame] {
        frames.filter {
            FrameStatus.isActive($0, now: now)
                && pending($0, plane: plane, target: target) != nil
                && verb($0, plane: plane) != nil
                && !inFlight($0, now: now)
        }
    }

    /// "Update 3 active frames to FrameOS 2026.12.3", and what is installed
    /// first when a required upgrade stop lies on the way (docs/upgrade-stops.md).
    public static func updateAllTitle(_ frames: [Frame], plane: PlaneKind, target: String?, stops: [UpgradeStop]) -> String {
        let count = frames.count
        let version = frames.lazy.compactMap { pending($0, plane: plane, target: target)?.to }.first
        let title = "Update \(count) active \(count == 1 ? "frame" : "frames")\(version.map { " to FrameOS \($0)" } ?? "")"
        let firstStops = frames.compactMap { frame in
            UpgradeStops.between(frame.frameosVersion, target, component: UpgradeStops.component(isEmbedded: frame.isEmbedded),
                                 stops: stops).first?.version
        }
        guard !firstStops.isEmpty else { return title }
        let first = Set(firstStops).count == 1 ? "FrameOS \(firstStops[0])" : "a required release"
        return "\(title) (\(firstStops.count == count ? "all" : String(firstStops.count)) to \(first) first)"
    }

    // MARK: the parts

    static func displayDevice(_ frame: Frame) -> String? {
        frame["device"].nonNull?.stringValueIfString ?? frame.hardware["device"]?.stringValueIfString
    }

    /// Whether the board's flash has two app slots (the SPA's embeddedOtaSupported).
    static func otaSupported(_ frame: Frame) -> Bool {
        let embedded = frame["embedded"]
        let flash = embedded?["layout"]?["flash"]
        if case .bool(let supported)? = flash?["otaSupported"] { return supported }
        let fallback = embedded?["platform"]?.stringValueIfString == "esp32" ? "4MB" : "8MB"
        let size = (flash?["flashSize"].nonNull ?? embedded?["flashSize"].nonNull ?? .string(fallback)).stringValueIfString ?? "8MB"
        let normalized = size.uppercased().filter { !$0.isWhitespace }
        return normalized != "2MB" && normalized != "4MB"
    }

    /// An adopted Buildroot card with no Remote, no SSH password and no keys
    /// (the SPA's isAdminApiOnlyFrame).
    static func adminLoginIsOnlyAccess(_ frame: Frame) -> Bool {
        let agent = frame["agent"]
        if agent?["agentEnabled"]?.boolValue == true && agent?["agentRunCommands"]?.boolValue == true { return false }
        if !(frame["ssh_pass"]?.stringValueIfString ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
        if !(frame["ssh_keys"]?.arrayValue ?? []).isEmpty { return false }
        return frame["buildroot"]?["adopted"]?.boolValue == true
    }

    /// A version as the cloud compares them: trimmed, without the tag's "v".
    static func bare(_ value: String?) -> String? {
        guard var text = value?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        if text.hasPrefix("v") || text.hasPrefix("V") { text.removeFirst() }
        return text.isEmpty ? nil : text
    }

    /// The SPA's normalizeFrameosVersion: the release number in it, else what stands before a "+".
    static func release(_ value: JSONValue?) -> String? {
        guard let text = value?.stringValueIfString?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        if let found = text.range(of: #"[0-9]+\.[0-9]+\.[0-9]+"#, options: .regularExpression) { return String(text[found]) }
        return String(text.prefix { $0 != "+" })
    }
}

/// What the account's plane can update its frames to.
public struct FrameReleases: Equatable, Sendable {
    public var plane: PlaneKind
    /// The newest published release, and the required upgrade stops listed with it.
    public var release: String?
    public var stops: [UpgradeStop]
    /// A backend's own FrameOS version: what it deploys.
    public var backendVersion: String?

    public init(plane: PlaneKind, release: String? = nil, stops: [UpgradeStop] = [], backendVersion: String? = nil) {
        self.plane = plane
        self.release = release
        self.stops = stops
        self.backendVersion = backendVersion
    }

    /// What a frame is compared with to say it is behind.
    public var target: String? { plane == .cloud ? release : backendVersion }

    /// An update waiting for a frame, in what the frame page says about it.
    public struct Offer: Equatable, Sendable {
        public var verb: FrameUpdate.Verb
        public var from: String
        public var to: String
        /// The sentence about a required upgrade stop on the way.
        public var notice: String?
    }

    /// The update waiting for a frame that can take it from here, or nil.
    public func offer(_ frame: Frame) -> Offer? {
        guard let verb = FrameUpdate.verb(frame, plane: plane),
              let pending = FrameUpdate.pending(frame, plane: plane, target: target) else { return nil }
        // Only a full deploy brings the backend's own version: the others
        // fetch the newest release.
        let to = verb == .fullDeploy ? pending.to : FrameUpdate.bare(release) ?? pending.to
        return Offer(verb: verb, from: pending.from, to: to,
                     notice: UpgradeStops.notice(pending.from, to, component: UpgradeStops.component(isEmbedded: frame.isEmbedded),
                                                 stops: stops))
    }

    public func needing(_ frames: [Frame], now: Double = FrameTime.nowMs()) -> [Frame] {
        FrameUpdate.needing(frames, plane: plane, target: target, now: now)
    }

    public func updateAllTitle(_ frames: [Frame]) -> String {
        FrameUpdate.updateAllTitle(frames, plane: plane, target: target, stops: stops)
    }
}
