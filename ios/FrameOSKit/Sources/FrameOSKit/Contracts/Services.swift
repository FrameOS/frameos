import Foundation

/// The services whose keys scenes read (docs/service-keys.md): those FrameOS
/// knows (`KnownService`, generated from docs/services.json) and any other, a
/// name with keys of the owner's own. The name rule is the SPA's
/// (`utils/services.ts`), pinned by docs/service-key-fixtures.json.
public enum Services {
    private static let taken = Set((KnownService.all.map(\.id) + KnownService.otherGroups).map { $0.lowercased() })
    /// What a JavaScript object answers to by itself.
    private static let objectNames: Set<String> = [
        "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "toString", "valueOf",
    ]

    private static func isName(_ name: String) -> Bool {
        name.range(of: "^[A-Za-z][A-Za-z0-9_]{0,40}$", options: .regularExpression) != nil && !name.contains("\n")
            && !objectNames.contains(name)
    }

    /// A service FrameOS does not know: every field of it is a key of the owner's.
    public static func isOwnService(_ name: String) -> Bool { isName(name) && !taken.contains(name.lowercased()) }

    /// "todoist.token" as its service and field, nil for no such name.
    public static func ownKeyName(_ name: String) -> (service: String, field: String)? {
        let parts = name.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2, isOwnService(parts[0]), isName(parts[1]) else { return nil }
        return (parts[0], parts[1])
    }

    public static func title(_ service: String) -> String {
        KnownService.all.first { $0.id == service }?.title ?? service
    }

    /// The fields a form shows of a service: those a frame gets, or an own one's keys as saved.
    public static func fields(_ service: String, in settings: [String: JSONValue]) -> [(name: String, label: String)] {
        if let known = KnownService.all.first(where: { $0.id == service }) { return known.fields.map { ($0.name, $0.label) } }
        return (settings[service]?.objectValue ?? [:]).keys.sorted().map { ($0, "\(service).\($0)") }
    }

    /// The services with a key saved, those FrameOS knows first.
    public static func withKeys(_ settings: [String: JSONValue]) -> [String] {
        let own = settings.keys.filter(isOwnService).sorted()
        return (KnownService.all.map(\.id) + own).filter { service in
            fields(service, in: settings).contains { !(settings[service]?[$0.name]?.stringValue ?? "").isEmpty }
        }
    }

    /// What installing a scene grants it: the plane hands over only what the
    /// scene declares among these, the known services and those of the owner's
    /// own with a key saved.
    static func grantable(_ settings: [String: JSONValue]) -> [String] {
        KnownService.all.map(\.id) + settings.keys.filter(isOwnService).sorted()
    }
}
