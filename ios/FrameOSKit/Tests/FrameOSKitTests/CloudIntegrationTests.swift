import Foundation
import Testing
@testable import FrameOSKit

/// The app's cloud path, signed in, against a cloud you can write to (a
/// local dev server, never production): the session and its Origin, frames
/// and their commands, a store scene installed, activated and removed,
/// settings, schedule and button actions, photos, the account, sign-out.
/// Skipped unless FRAMEOS_IT_CLOUD_EMAIL and FRAMEOS_IT_CLOUD_PASSWORD name a
/// verified account without two-factor sign-in on FRAMEOS_IT_CLOUD. The
/// frame steps need a frame on the account (a virtual frame does: the hub
/// runs its device); the install takes FRAMEOS_IT_CLOUD_SCENE from the store
/// (default "Word clock", which asks for no keys).
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["FRAMEOS_IT_CLOUD_EMAIL"] != nil))
struct CloudIntegrationTests {
    static var environment: [String: String] { ProcessInfo.processInfo.environment }
    static var baseURL: URL { URL(string: environment["FRAMEOS_IT_CLOUD"] ?? "http://localhost:3000")! }

    func signedIn() async throws -> FrameOSService {
        let step = try await AuthService.cloudSignIn(baseURL: Self.baseURL, email: Self.environment["FRAMEOS_IT_CLOUD_EMAIL"] ?? "",
                                                     password: Self.environment["FRAMEOS_IT_CLOUD_PASSWORD"] ?? "")
        guard case .signedIn(let account, let client) = step else {
            throw APIError(status: 0, message: "The test account has two-factor sign-in: use one without.")
        }
        #expect(client.cookies().contains { $0.name.contains("session") }, "the session cookie")
        // What the Keychain keeps brings the same account back.
        let restored = APIClient(account: account, credentials: AccountCredentials.load(accountId: account.id) ?? AccountCredentials())
        return FrameOSService(client: restored)
    }

    /// Layouts on the account's first frame (LayoutRoundTrip).
    @Test func layouts() async throws {
        let service = try await signedIn()
        let frame = try #require(try await service.frames().first, "the account has no frame")
        try await LayoutRoundTrip.run(service, frameId: frame.id)
    }

    /// Add frame's "Link a frame that already runs", both sides: this test is
    /// the frame that asks (the runtime's cloud/device_flow.nim) and enrolls.
    @Test func linkingByCode() async throws {
        let service = try await signedIn()
        func asFrame(_ path: String, _ body: JSONValue, bearer: String? = nil) async throws -> JSONValue {
            var request = URLRequest(url: Self.baseURL.appendingPathComponent(path))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
            request.httpBody = try JSONEncoder().encode(body)
            return try JSONDecoder().decode(JSONValue.self, from: try await URLSession(configuration: .ephemeral).data(for: request).0)
        }
        func ask() async throws -> (device: String, user: String) {
            let started = try await asFrame("api/device/start", [
                "client_kind": "frame", "public_display_name": "iOS linked frame", "local_origin": "http://10.0.0.42:8787",
                "scopes": ["frame:link", "frame:managed"],
            ])
            return (try #require(started["device_code"]?.stringValue), try #require(started["user_code"]?.stringValue))
        }

        // Not mine: the code is spent.
        let other = try await ask()
        try await service.denyDeviceLink(try await service.deviceLinkRequest(code: other.user))
        #expect(try await service.deviceLinkRequest(code: other.user).canLink == false)

        let code = try await ask()
        // As typed: the dash left out, lower case.
        let typed = LinkCode.input(code.user.lowercased().replacingOccurrences(of: "-", with: ""))
        let waiting = try await service.deviceLinkRequest(code: typed)
        #expect(waiting.canLink && waiting.name == "iOS linked frame" && waiting.localOrigin == "http://10.0.0.42:8787")
        let known = Set(try await service.frames().map(\.id))
        try await service.approveDeviceLink(waiting)
        #expect(EnrolledFrame.find(try await service.frames(), known: known) == nil, "it has not enrolled yet")

        let token = try #require(try await asFrame("api/device/poll", ["device_code": .string(code.device)])["access_token"]?.stringValue)
        let key = Data((0..<32).map { _ in UInt8.random(in: 0...255) }).base64EncodedString()
        _ = try await asFrame("api/frames/enroll", ["name": "iOS linked frame", "public_key": .string(key), "hardware": ["platform": "pi-zero2w"]],
                              bearer: token)
        let frame = try #require(EnrolledFrame.find(try await service.frames(), known: known))
        #expect(frame.displayName == "iOS linked frame" && frame.status != "pending")
        try await service.delete(frame)
    }

    /// Add frame's virtual frame, on a plan that has them (else the refusal says why).
    @Test func virtualFrame() async throws {
        let service = try await signedIn()
        do {
            let made = try await service.createVirtualFrame(name: "iOS virtual frame", width: 800, height: 480)
            #expect(made.frame.displayName == "iOS virtual frame")
            let url = try #require(made.viewURL)
            let (_, answer) = try await URLSession(configuration: .ephemeral).data(from: url)
            #expect((answer as? HTTPURLResponse)?.statusCode == 200, "\(url) with no sign-in")
            try await service.delete(made.frame)
        } catch let error as APIError where error.code == "cloud_rendered_frame_quota_exceeded" {
            #expect(!error.message.contains("_"), "\(error.message)")
        }
    }

    @Test func endToEnd() async throws {
        let service = try await signedIn()
        let client = service.client

        // The account.
        _ = try await service.accountSummary()
        _ = try await service.serviceSettings()
        _ = try await service.chats(frame: nil)

        // The store, both shelves.
        let store = try await service.catalog()
        _ = try await service.catalog(mine: true)

        // A frame: commands, a store scene, settings.
        if var frame = try await service.frames().first {
            frame = try await service.frame(frame.id)
            let rendered = try await service.render(frame)
            if case .failed(let error) = rendered.kind { Issue.record("render: \(error)") }
            _ = try await service.commands(frame)
            _ = try await service.logs(frame)
            _ = try await service.metrics(frame)

            let wanted = Self.environment["FRAMEOS_IT_CLOUD_SCENE"] ?? "Word clock"
            if let item = store.items.first(where: { $0.name == wanted }) ?? store.items.first(where: { !$0.needsShell }) {
                let outcome = try await service.install(item, on: frame, activate: true)
                if case .failed(let error) = outcome.kind { Issue.record("install: \(error)") }
                frame = try await service.frame(frame.id)
                let scenes = try await service.installedScenes(frame)
                let installed = try #require(scenes.first { $0.name == item.name }, "\(item.name) is not on the list: \(scenes.map(\.name))")
                _ = try await service.states(frame)
                _ = try await service.activate(frame, sceneId: installed.id)

                // Settings, schedule and button actions, as the frame's profile allows.
                let editable = service.editableSettings(frame)
                #expect(!editable.contains("interval"))
                _ = try await service.saveSchedule(frame, events: [ScheduleEvent.new(sceneId: installed.id, hour: 7, minute: 15, weekday: 8)], disabled: false)
                frame = try await service.frame(frame.id)
                #expect(service.schedule(frame).events.first?.hour == 7)

                _ = try await service.removeScene(frame, installed)
                frame = try await service.frame(frame.id)
                #expect(try await service.installedScenes(frame).contains { $0.id == installed.id } == false)
            }
        }

        // The live socket: the hub's /api/frames/updates, on the app's origin
        // in production (nginx). A dev server runs the hub on a port of its
        // own, so this is asked for: FRAMEOS_IT_CLOUD_LIVE=1.
        if Self.environment["FRAMEOS_IT_CLOUD_LIVE"] == "1" {
            final class Seen: @unchecked Sendable { var connected = false }
            let seen = Seen()
            let live = LiveUpdates(client: client) { event in
                if case .connected = event { seen.connected = true }
            }
            live.start()
            for _ in 0..<50 where !seen.connected { try await Task.sleep(nanoseconds: 100_000_000) }
            live.stop()
            #expect(seen.connected, "the live socket did not open")
        }

        // Photos: the contract both planes serve.
        let status = try await service.photosStatus()
        if status.ready {
            let album = "iOS test \(Int(Date().timeIntervalSince1970))"
            try await service.createAlbum(album)
            let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==")!
            let stored = try await service.uploadPhoto(folder: album, filename: "dot.png", data: png)
            #expect(stored == "\(album)/dot.png")
            let photo = try #require(try await service.photos(in: album).first)
            #expect(photo.width == 2)
            _ = try await service.photoThumbnail(photo.path, version: photo.version)
            try await service.renamePhoto(photo.path, to: "pixel.png")
            let share = try await service.createShare(path: album, name: "iOS")
            #expect(share.token.hasPrefix("pk_"))
            #expect(service.shareURL(share).hasPrefix("http"))
            try await service.deleteShare(share)
            try await service.deletePhotos([album])
        }

        // Sign out: the session is gone.
        let cookies = client.cookies()
        await AuthService.signOut(client)
        let byCookie = APIClient(account: client.account, credentials: AccountCredentials(cookies: cookies.map(StoredCookie.init)))
        do {
            _ = try await byCookie.call("GET", "/api/frames")
            Issue.record("the session still works after signing out")
        } catch let error as APIError {
            #expect(error.isUnauthorized)
        }
    }

    /// The web sign-in handoff (Google, passkeys) without a browser: a password
    /// session plays the browser's, already signed in, so the cloud asks first;
    /// "Continue" yields the code the app trades for a session of its own, once.
    @Test func webSignInHandoff() async throws {
        let browser = try await signedIn().client
        let request = CloudWebSignIn(baseURL: Self.baseURL)
        let cookieHeader = browser.cookies().map { "\($0.name)=\($0.value)" }.joined(separator: "; ")

        final class NoRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
            func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                            newRequest request: URLRequest) async -> URLRequest? { nil }
        }
        // Older than the request by more than the cloud's second of slack.
        try await Task.sleep(nanoseconds: 2_500_000_000)
        let visitor = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)
        var visit = URLRequest(url: request.url)
        visit.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        let (_, response) = try await visitor.data(for: visit)
        let location = try #require((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Location"))
        let ask = try #require(URLComponents(url: URL(string: location, relativeTo: request.url)!.absoluteURL, resolvingAgainstBaseURL: false))
        #expect(ask.path == "/login/app", "a session from before the request is asked about, not handed on")
        let token = try #require(ask.queryItems?.first { $0.name == "request" }?.value)

        // "Continue as …"
        let pressed = try await browser.call("POST", "/api/auth/app/authorize", body: .json(["request": .string(token)]))
        let callback = try #require(URL(string: pressed["redirect"]?.stringValue ?? ""))
        #expect(callback.scheme == "frameos")

        let (account, app) = try await AuthService.cloudFinishWebSignIn(request, callback: callback, expecting: browser.account)
        #expect(account.email.lowercased() == browser.account.email.lowercased())
        #expect(account.id == browser.account.id, "kept under the account it confirmed")
        _ = try await FrameOSService(client: app).frames()
        #expect(app.cookies().map(\.value) != browser.cookies().map(\.value), "a session of the app's own")

        // A code is spent once.
        await #expect(throws: APIError.self) { try await AuthService.cloudFinishWebSignIn(request, callback: callback) }
        await AuthService.endCloudSession(app)
    }
}
