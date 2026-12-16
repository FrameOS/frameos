import Foundation

// Adding a frame from the app: linking one that already runs to FrameOS
// Cloud by the code it shows, adopting one into a self-hosted backend, and a
// virtual frame on either. Each is the route the web's Add frame calls
// (docs/mobile-apps.md); flashing a board and an SD card stay on the web. What
// the forms decide is Contracts/AddFrame.swift; the Android kit's twin is
// services/AddFrame.kt.

/// Who asks to be linked with a code (`GET /api/device/request`). What it
/// says of itself is its own word: the code on its screen is the proof.
public struct DeviceLinkRequest: Equatable, Sendable {
    public let code: String
    public let name: String
    /// A frame, or a whole FrameOS backend that connects to the cloud.
    public let isFrame: Bool
    /// A frame already linked that asks for other features: no new frame comes of it.
    public let isScopeChange: Bool
    /// Its address on its own network, as it reported it.
    public let localOrigin: String?
    public let status: String

    public init(_ answer: JSONValue, typed: String) {
        code = answer["user_code"]?.stringValue ?? typed
        isFrame = answer["client_kind"]?.stringValue == "frame"
        let name = answer["public_display_name"]?.stringValue ?? ""
        self.name = name.isEmpty ? "FrameOS \(isFrame ? "frame" : "backend")" : name
        isScopeChange = answer["scope_change"]?.boolValue ?? false
        localOrigin = answer["local_origin"]?.stringValue
        status = answer["status"]?.stringValue ?? ""
    }

    /// A frame that waits for its owner, the one thing the app approves.
    public var canLink: Bool { isFrame && !isScopeChange && status == "pending" }

    /// Why there is nothing to approve here (nil: there is).
    public var refusal: String? {
        switch status {
        case "approved": return APIError.words(for: "device_request_approved", status: 409)
        case "denied": return APIError.words(for: "device_request_denied", status: 409)
        case "expired": return APIError.words(for: "device_request_expired", status: 409)
        default: break
        }
        if !isFrame { return "That code is from a FrameOS backend, not a frame. Connect a backend on the web." }
        if isScopeChange { return "This frame is linked already and asks for other features. Approve those on the web." }
        return nil
    }
}

/// A virtual frame just made, and the link that shows its picture. Anyone
/// with the link sees it.
public struct NewVirtualFrame: Equatable, Sendable {
    public let frame: Frame
    public let viewURL: URL?
}

extension FrameOSService {
    /// Who waits with this code.
    public func deviceLinkRequest(code: String) async throws -> DeviceLinkRequest {
        DeviceLinkRequest(try await client.get("/api/device/request", query: ["user_code": code]), typed: code)
    }

    /// Link the frame to this account (the cloud asks for a recent sign-in:
    /// `reauth_required`). The frame enrolls itself at its next look, seconds later.
    public func approveDeviceLink(_ request: DeviceLinkRequest) async throws {
        try await client.call("POST", "/api/device/authorize", body: .json(["user_code": .string(request.code)]))
    }

    public func denyDeviceLink(_ request: DeviceLinkRequest) async throws {
        try await client.call("POST", "/api/device/deny", body: .json(["user_code": .string(request.code)]))
    }

    /// The address a new frame is told this backend at.
    public func newFrameServerHost() async -> String {
        let defaults = (try? await serviceSettings())?["defaults"]
        return ServerAddress.newFrameServerHost(reached: account.baseURL, defaults: defaults)
    }

    /// Take over a frame that runs on its own (`POST /api/frames/adopt`). The
    /// backend waits for an ESP32 to restart and hand over its scenes.
    public func adoptFrame(_ adoption: AdoptFrame) async throws -> Frame {
        let answer = try await client.call("POST", "/api/frames/adopt", body: .json(.object(adoption.requestBody)), timeout: 180)
        return try Self.addedFrame(answer)
    }

    /// A frame with no hardware: the plane renders its scenes and shows the
    /// picture at a link. `colorMode` is a backend's alone.
    public func createVirtualFrame(name: String, width: Int, height: Int, colorMode: String? = nil,
                                   timeZone: String = TimeZone.current.identifier) async throws -> NewVirtualFrame
    {
        let name = AdoptFrame.trimmed(name)
        switch kind {
        case .cloud:
            var body: [String: JSONValue] = ["width": .number(Double(width)), "height": .number(Double(height)),
                                             "timezone": .string(timeZone)]
            if !name.isEmpty { body["name"] = .string(name) }
            let answer = try await client.call("POST", "/api/frames/virtual", body: .json(.object(body)))
            return NewVirtualFrame(frame: try Self.addedFrame(answer),
                                   viewURL: answer["virtual"]?["view_url"]?.stringValue.flatMap(URL.init(string:)))
        case .backend:
            // The SPA's setVirtualInstallValues (scenes/frames/NewFrame.tsx),
            // then the size through the frame's own save: the create route takes none.
            let answer = try await client.call("POST", "/api/frames/new", body: .json([
                "mode": "embedded", "platform": "virtual", "device": "virtual", "frame_host": "", "gpio_buttons": [],
                "name": .string(name.isEmpty ? "Virtual frame" : name),
                "server_host": .string(await newFrameServerHost()),
                "device_config": .object(colorMode.map { ["colorMode": .string($0)] } ?? [:]),
            ]))
            let made = try Self.addedFrame(answer)
            try await client.call("POST", Self.framePath(made.id),
                                  body: .json(["width": .number(Double(width)), "height": .number(Double(height))]))
            let frame = try await frame(made.id)
            return NewVirtualFrame(frame: frame, viewURL: backendViewURL(frame))
        }
    }

    /// A backend's page of a virtual frame's picture, for any browser that
    /// has the link (the SPA's `virtualPageUrl`): the token in it shows the
    /// picture and opens nothing else.
    func backendViewURL(_ frame: Frame) -> URL? {
        guard let token = frame.deviceConfig["viewToken"]?.stringValue, !token.isEmpty else { return nil }
        // Not `client.url`: this route is open to anyone with the token, outside the project's paths.
        var page = URLComponents(url: account.baseURL.appendingPathComponent("api/frames/\(frame.id)/virtual/page"),
                                 resolvingAgainstBaseURL: false)
        page?.queryItems = [URLQueryItem(name: "k", value: token)]
        return page?.url
    }

    private static func addedFrame(_ answer: JSONValue) throws -> Frame {
        guard let object = answer["frame"]?.objectValue else {
            throw APIError(status: 0, message: "The frame did not come back.")
        }
        return Frame(raw: object)
    }
}
