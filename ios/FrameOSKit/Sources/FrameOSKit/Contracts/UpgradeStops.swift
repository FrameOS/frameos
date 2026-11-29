import Foundation

/// A required upgrade stop (docs/upgrade-stops.md): a release nothing of
/// `components` may be updated past without having run it first.
public struct UpgradeStop: Equatable, Sendable {
    public var version: String
    public var components: [String]
    public var reason: String

    public init(version: String, components: [String], reason: String) {
        self.version = version
        self.components = components
        self.reason = reason
    }
}

/// A port of frontend/src/utils/upgradeStops.ts. Both replay
/// docs/upgrade-stops-fixtures.json (`next`, `merge`, `parse` and the
/// `notice` the app shows before an update), as the backend and the Linux
/// runtime replay its rules. The table is the one the plane serves beside its
/// release listing (`upgrade_stops` on GET /api/frames/firmware), so the app
/// carries none of its own.
public enum UpgradeStops {
    /// "v2026.9.3+ced9" -> "2026.9.3"; nil for anything that is not dotted
    /// numbers (a developer's build, "unknown", "").
    public static func normalize(_ value: String?) -> String? {
        guard var cleaned = value?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        if cleaned.hasPrefix("v") { cleaned.removeFirst() }
        if let plus = cleaned.firstIndex(of: "+") { cleaned = String(cleaned[..<plus]) }
        guard !cleaned.isEmpty else { return nil }
        var parts: [String] = []
        for part in cleaned.split(separator: ".", omittingEmptySubsequences: false) {
            guard !part.isEmpty, part.allSatisfy({ $0.isASCII && $0.isNumber }), let number = Int(part) else { return nil }
            parts.append(String(number))
        }
        return parts.joined(separator: ".")
    }

    static func key(_ version: String) -> [Int] {
        var parts = version.split(separator: ".").map { Int($0) ?? 0 }
        while parts.count < 3 { parts.append(0) }
        return parts
    }

    /// Both normalized, never nil.
    public static func compare(_ left: String, _ right: String) -> Int {
        let a = key(left), b = key(right)
        for index in 0..<max(a.count, b.count) {
            let x = index < a.count ? a[index] : 0
            let y = index < b.count ? b[index] : 0
            if x != y { return x < y ? -1 : 1 }
        }
        return 0
    }

    /// Both tables in one, by version, oldest first: a version in both gets
    /// the components of both and the first's reason (the second's when the
    /// first has none).
    public static func merge(_ first: [UpgradeStop], _ second: [UpgradeStop]) -> [UpgradeStop] {
        var merged: [UpgradeStop] = []
        for stop in first + second {
            if let index = merged.firstIndex(where: { $0.version == stop.version }) {
                merged[index].components = Array(Set(merged[index].components + stop.components)).sorted()
                if merged[index].reason.isEmpty { merged[index].reason = stop.reason }
            } else {
                merged.append(UpgradeStop(version: stop.version, components: Array(Set(stop.components)).sorted(),
                                          reason: stop.reason))
            }
        }
        return merged.sorted { compare($0.version, $1.version) < 0 }
    }

    /// The stops of an upgrade-stops.json document (or a plane's listing,
    /// whose `upgrade_stops` go in as `stops`), normalized and oldest first.
    /// What is not a stop is left out, never an error.
    public static func parse(_ document: JSONValue?) -> [UpgradeStop] {
        guard let object = document?.objectValue, let raw = object["stops"]?.arrayValue else { return [] }
        var stops: [UpgradeStop] = []
        for entry in raw {
            guard let fields = entry.objectValue,
                  case .string(let rawVersion)? = fields["version"],
                  let version = normalize(rawVersion),
                  let components = fields["components"]?.arrayValue else { continue }
            let names = components.compactMap { value -> String? in
                if case .string(let name) = value, !name.isEmpty { return name }
                return nil
            }
            guard !names.isEmpty else { continue }
            var reason = ""
            if case .string(let text)? = fields["reason"] { reason = text }
            stops.append(UpgradeStop(version: version, components: names, reason: reason))
        }
        return merge(stops, [])
    }

    /// The stops of `component` strictly between `current` and `target`,
    /// oldest first. None when either is no release number, or it is no upgrade.
    public static func between(_ current: String?, _ target: String?, component: String,
                               stops: [UpgradeStop]) -> [UpgradeStop] {
        guard let currentVersion = normalize(current), let targetVersion = normalize(target),
              compare(targetVersion, currentVersion) > 0 else { return [] }
        return merge(stops, []).filter {
            $0.components.contains(component)
                && compare(currentVersion, $0.version) < 0
                && compare($0.version, targetVersion) < 0
        }
    }

    /// The release to install next on the way from `current` to `target`:
    /// the oldest stop between them, else `target` itself, as given.
    public static func next(_ current: String?, _ target: String, component: String,
                            stops: [UpgradeStop]) -> String {
        between(current, target, component: component, stops: stops).first?.version ?? target
    }

    /// What the app says before an update that lands on a stop, or nil when
    /// the update goes straight to `target`. The SPA's upgradeStopNotice, word
    /// for word (the corpus's `notice` cases).
    public static func notice(_ current: String?, _ target: String?, component: String,
                              stops: [UpgradeStop]) -> String? {
        let ahead = between(current, target, component: component, stops: stops)
        guard let first = ahead.first, let targetVersion = normalize(target) else { return nil }
        let rest = ahead.count > 1
            ? " \(ahead.count - 1) more required \(ahead.count == 2 ? "release follows" : "releases follow") before \(targetVersion)."
            : " Update again once it runs to get \(targetVersion)."
        let reason = first.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let why = reason.isEmpty ? "" : " \(reason)\(reason.hasSuffix(".") || reason.hasSuffix("!") || reason.hasSuffix("?") ? "" : ".")"
        return "This update installs FrameOS \(first.version) first: it has to run before anything newer.\(why)\(rest)"
    }

    /// The component a frame's update belongs to: an ESP32's firmware or a
    /// Linux frame's runtime.
    public static func component(isEmbedded: Bool) -> String {
        isEmbedded ? "esp32" : "linux"
    }
}

/// GET /api/frames/firmware, as the app reads it: the newest release (its
/// tag, "v2027.2.1") and the required upgrade stops beside it.
public struct ReleaseListing: Equatable, Sendable {
    public var release: String?
    public var upgradeStops: [UpgradeStop]

    public init(_ answer: JSONValue) {
        release = answer["release"]?.stringValue
        upgradeStops = UpgradeStops.parse(.object(["stops": answer["upgrade_stops"] ?? .array([])]))
    }
}
