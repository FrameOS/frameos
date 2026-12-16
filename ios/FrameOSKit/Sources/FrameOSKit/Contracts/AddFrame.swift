import Foundation

// Adding a frame: what the web's forms decide before they ask the plane, held
// to them by docs/add-frame-fixtures.json (AddFrameFixtureTests). The
// requests are Services/AddFrameService.swift; the Android kit's twin is
// contracts/AddFrame.kt.

/// What the web's Adopt frame pane sends a self-hosted backend (the SPA's
/// frontend/src/scenes/frames/adoptFrame.ts). Two ways in: the six-digit code
/// the frame shows on its own screen (Settings, the gear, Link to backend), or a
/// Pi's admin login.
public struct AdoptFrame: Equatable, Sendable {
    public enum Method: String, Sendable, CaseIterable { case code, login }

    public static let codeDigits = 6

    public var method: Method
    /// The frame's address, as the backend reaches it.
    public var host: String
    /// Left empty, the backend tries 8787 (a Pi) and, with a code, 80 (an ESP32).
    public var port: String
    public var code: String
    public var adminUser: String
    public var adminPassword: String
    /// The backend's address, as the frame reaches it.
    public var serverHost: String
    public var name: String

    public init(method: Method = .code, host: String = "", port: String = "", code: String = "", adminUser: String = "",
                adminPassword: String = "", serverHost: String = "", name: String = "")
    {
        self.method = method
        self.host = host
        self.port = port
        self.code = code
        self.adminUser = adminUser
        self.adminPassword = adminPassword
        self.serverHost = serverHost
        self.name = name
    }

    /// What the code field keeps of what was typed or pasted: digits, six at most.
    public static func codeInput(_ typed: String) -> String {
        String(typed.filter { ("0"..."9").contains($0) }.prefix(codeDigits))
    }

    /// What the frame page's QR code says (docs/scene-settings.md "Connecting
    /// the frame"): "10.0.0.42:8787 123456", the port left out when it is 80.
    /// nil for anything else, which is an address as typed.
    public static func paste(_ typed: String) -> (host: String, port: String, code: String)? {
        let pattern = #"^\s*([^\s:/\[\]]+|\[[0-9A-Fa-f:]+\])(?::([0-9]{1,5}))?\s+([0-9]{3}[\s-]?[0-9]{3})\s*$"#
        guard let expression = try? NSRegularExpression(pattern: pattern),
              let match = expression.firstMatch(in: typed, range: NSRange(typed.startIndex..., in: typed))
        else { return nil }
        func group(_ index: Int) -> String { Range(match.range(at: index), in: typed).map { String(typed[$0]) } ?? "" }
        return (group(1), group(2), codeInput(group(3)))
    }

    /// The address field as it is typed: pasted from the frame's QR code, it fills the port and the code too.
    public mutating func typeHost(_ typed: String) {
        guard let pasted = Self.paste(typed) else {
            host = typed
            return
        }
        method = .code
        host = pasted.host
        port = pasted.port
        code = pasted.code
    }

    /// A backend address no frame can reach: the very machine, as it names itself.
    public static func isLoopback(_ serverHost: String) -> Bool {
        trimmed(serverHost).range(of: #"^(https?://)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)(:[0-9]+)?/?$"#,
                                  options: [.regularExpression, .caseInsensitive]) != nil
    }

    public var canSubmit: Bool {
        if Self.trimmed(host).isEmpty || Self.trimmed(serverHost).isEmpty { return false }
        switch method {
        case .code: return code.count == Self.codeDigits
        case .login: return !Self.trimmed(adminUser).isEmpty && !adminPassword.isEmpty
        }
    }

    /// The body of `POST /api/frames/adopt`.
    public var requestBody: [String: JSONValue] {
        var body: [String: JSONValue] = [
            "frame_host": .string(Self.trimmed(host)),
            "server_host": .string(Self.trimmed(serverHost)),
        ]
        if let port = Int(Self.trimmed(port)), port > 0 { body["frame_port"] = .number(Double(port)) }
        switch method {
        case .code:
            body["code"] = .string(code)
        case .login:
            body["admin_username"] = .string(Self.trimmed(adminUser))
            body["admin_password"] = .string(adminPassword)
        }
        let name = Self.trimmed(name)
        if !name.isEmpty { body["name"] = .string(name) }
        return body
    }

    static func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
}

/// The code a frame shows for FrameOS Cloud (Settings, the gear, Link to
/// cloud): eight letters and digits, the dash in the middle optional.
public enum LinkCode {
    public static let length = 8

    /// What the code field keeps of what was typed or pasted. The link the
    /// frame's QR code holds (`…/device?user_code=H7LU-JLWN`) is its code.
    public static func input(_ typed: String) -> String {
        var text = Substring(typed)
        if let query = text.range(of: "user_code=") {
            text = text[query.upperBound...].prefix { $0 != "&" && $0 != "#" }
        }
        var kept = ""
        var letters = 0
        for character in text.uppercased() where letters < length {
            if character == "-" {
                kept.append(character)
            } else if character.isASCII, character.isLetter || character.isNumber {
                kept.append(character)
                letters += 1
            }
        }
        return kept
    }

    public static func isWhole(_ code: String) -> Bool { code.filter { $0 != "-" }.count == length }
}

/// Which frame of the list is the one just linked (the cloud's `findEnrolledFrame`,
/// cloud-frontend/src/components/enrollmentWatch.ts): the newest that was not
/// there before, one that waits for its owner first.
public enum EnrolledFrame {
    /// How often the list is asked while a linked frame is on its way, and
    /// after how long there is something to say about it (the web's numbers).
    public static let pollSeconds: Double = 5
    public static let hintSeconds: Double = 120

    public static func find(_ frames: [Frame], known: Set<String>) -> Frame? {
        let fresh = frames.filter { !$0.id.isEmpty && !known.contains($0.id) }
        func created(_ frame: Frame) -> String { frame["created_at"]?.stringValue ?? "" }
        func newest(_ frames: [Frame]) -> Frame? { frames.max { created($0) < created($1) } }
        return newest(fresh.filter { $0.status == "pending" }) ?? newest(fresh)
    }
}

/// What a virtual frame is offered (the cloud's VirtualFrameForm.tsx, the
/// backend's `virtualColorModes` in frontend/src/devices.ts).
public enum VirtualFrame {
    public struct Size: Hashable, Sendable, Identifiable {
        public let label: String
        public let width: Int
        public let height: Int
        public var id: String { label }
    }

    public struct ColorMode: Hashable, Sendable, Identifiable {
        public let value: String
        public let label: String
        public var id: String { value }
    }

    public static let sizes = [
        Size(label: "800 × 480", width: 800, height: 480),
        Size(label: "1280 × 720 (HD)", width: 1280, height: 720),
        Size(label: "1920 × 1080 (Full HD)", width: 1920, height: 1080),
        Size(label: "1080 × 1920 (Full HD, portrait)", width: 1080, height: 1920),
        Size(label: "1024 × 768 (tablet)", width: 1024, height: 768),
    ]

    /// The smallest and largest side either plane takes.
    public static let sides = 16...4096

    public static let colorModes = [
        ColorMode(value: "rgb", label: "Full color"),
        ColorMode(value: "bw", label: "Black & white"),
        ColorMode(value: "gray4", label: "4-level grayscale"),
        ColorMode(value: "bwyr", label: "Black/White/Yellow/Red"),
        ColorMode(value: "sevencolor", label: "7-color ACeP"),
        ColorMode(value: "spectra6", label: "Spectra 6"),
    ]
}
