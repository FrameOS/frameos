import Foundation
import Testing
@testable import FrameOSKit

/// The iOS runner of docs/add-frame-fixtures.json: what the web's Add frame
/// forms decide, the app's decide the same.
@Suite struct AddFrameFixtureTests {
    static func cases(_ section: String) throws -> [JSONValue] {
        let cases = try #require(RepoFixtures.json("docs/add-frame-fixtures.json")[section]?.arrayValue)
        #expect(!cases.isEmpty, "\(section)")
        return cases
    }

    @Test func adoptPaste() throws {
        for kase in try Self.cases("adoptPaste") {
            let input = kase["input"]?.stringValue ?? ""
            let pasted = AdoptFrame.paste(input)
            let expected = kase["expected"]?.objectValue
            #expect((pasted == nil) == (expected == nil), "\(input)")
            guard let pasted, let expected else { continue }
            #expect(pasted.host == expected["host"]?.stringValue, "\(input)")
            #expect(pasted.port == expected["port"]?.stringValue, "\(input)")
            #expect(pasted.code == expected["code"]?.stringValue, "\(input)")
        }
    }

    @Test func adoptCode() throws {
        for kase in try Self.cases("adoptCode") {
            let input = kase["input"]?.stringValue ?? ""
            #expect(AdoptFrame.codeInput(input) == kase["expected"]?.stringValue, "\(input)")
        }
    }

    @Test func loopback() throws {
        for kase in try Self.cases("loopback") {
            let input = kase["input"]?.stringValue ?? ""
            #expect(AdoptFrame.isLoopback(input) == kase["expected"]?.boolValue, "\(input)")
        }
    }

    @Test func adoptRequest() throws {
        for kase in try Self.cases("adoptRequest") {
            let name = kase["name"]?.stringValue ?? ""
            let fields = try #require(kase["fields"])
            func field(_ key: String) -> String { fields[key]?.stringValue ?? "" }
            let adoption = AdoptFrame(method: try #require(AdoptFrame.Method(rawValue: field("method"))), host: field("host"),
                                      port: field("port"), code: field("code"), adminUser: field("adminUser"),
                                      adminPassword: field("adminPass"), serverHost: field("serverHost"), name: field("name"))
            #expect(adoption.canSubmit == kase["canSubmit"]?.boolValue, "\(name)")
            if let body = kase["body"]?.objectValue { #expect(adoption.requestBody == body, "\(name)") }
        }
    }

    @Test func serverHost() throws {
        for kase in try Self.cases("serverHost") {
            let reached = try #require(URL(string: kase["reached"]?.stringValue ?? ""))
            let host = ServerAddress.newFrameServerHost(reached: reached, defaults: kase["defaults"])
            #expect(host == kase["expected"]?.stringValue, "\(reached) \(kase["defaults"]?.jsonString() ?? "")")
        }
    }

    @Test func enrolled() throws {
        for kase in try Self.cases("enrolled") {
            let frames = (kase["frames"]?.arrayValue ?? []).compactMap(\.objectValue).map(Frame.init(raw:))
            let known = Set((kase["known"]?.arrayValue ?? []).compactMap(\.stringValue))
            #expect(EnrolledFrame.find(frames, known: known)?.id == kase["expected"]?.stringValue, "\(kase["name"]?.stringValue ?? "")")
        }
    }

    @Test func linkCode() throws {
        for kase in try Self.cases("linkCode") {
            let input = kase["input"]?.stringValue ?? ""
            let code = LinkCode.input(input)
            #expect(code == kase["expected"]?.stringValue, "\(input)")
            #expect(LinkCode.isWhole(code) == kase["whole"]?.boolValue, "\(input)")
        }
    }

    @Test func virtualChoices() throws {
        let sizes = try Self.cases("virtualSizes").map { kase in
            VirtualFrame.Size(label: kase["label"]?.stringValue ?? "", width: kase["width"]?.intValue ?? 0, height: kase["height"]?.intValue ?? 0)
        }
        #expect(VirtualFrame.sizes == sizes)
        let colors = try Self.cases("virtualColors").map { kase in
            VirtualFrame.ColorMode(value: kase["value"]?.stringValue ?? "", label: kase["label"]?.stringValue ?? "")
        }
        #expect(VirtualFrame.colorModes == colors)
    }

    @Test func typingTheAddress() {
        var adoption = AdoptFrame(method: .login, port: "80", code: "")
        adoption.typeHost("10.0.0.42")
        #expect(adoption.host == "10.0.0.42" && adoption.method == .login && adoption.port == "80")
        adoption.typeHost("10.0.0.42:8787 123 456")
        #expect(adoption == AdoptFrame(method: .code, host: "10.0.0.42", port: "8787", code: "123456"))
    }
}

/// The requests themselves, against a plane that answers what the cloud does.
@Suite struct AddFrameServiceTests {
    static func service(_ answers: [String: StandInCloud.Answer]) async throws -> (FrameOSService, StandInCloud) {
        let cloud = try StandInCloud(answers)
        let account = Account(kind: .cloud, baseURL: try await cloud.start(), email: "a@b.c")
        return (FrameOSService(client: APIClient(account: account, credentials: AccountCredentials())), cloud)
    }

    @Test func aFrameWaitingWithACode() async throws {
        let (service, cloud) = try await Self.service([
            "/api/device/request?user_code=H7LU-JLWN": .init(body: """
            {"client_kind":"frame","expires_at":"2030-01-01T00:00:00Z","local_origin":"http://uus2w.local:8787",
             "public_display_name":"uus2w","requested_scopes":[],"status":"pending","user_code":"H7LU-JLWN"}
            """),
            "/api/device/authorize": .init(body: #"{"error":"reauth_required","reauth":{"methods":{"password":true}}}"#, status: 403),
        ])
        defer { cloud.stop() }
        let request = try await service.deviceLinkRequest(code: "H7LU-JLWN")
        #expect(request.canLink && request.refusal == nil)
        #expect(request.name == "uus2w" && request.localOrigin == "http://uus2w.local:8787")
        await #expect { try await service.approveDeviceLink(request) } throws: { ($0 as? APIError)?.needsReauth == true }
    }

    @Test func noFrameWithThatCode() async throws {
        let (service, cloud) = try await Self.service([
            "/api/device/request?user_code=AAAA-AAAA": .init(body: #"{"error":"invalid_user_code"}"#, status: 404),
        ])
        defer { cloud.stop() }
        await #expect { try await service.deviceLinkRequest(code: "AAAA-AAAA") } throws: {
            ($0 as? APIError)?.message.hasPrefix("No frame is waiting with that code.") == true
        }
    }

    @Test func whatTheAppDoesNotApprove() {
        func request(_ fields: JSONValue) -> DeviceLinkRequest { DeviceLinkRequest(fields, typed: "AAAAAAAA") }
        let backend = request(["client_kind": "backend", "status": "pending"])
        #expect(!backend.canLink && backend.refusal?.contains("backend") == true && backend.name == "FrameOS backend")
        #expect(!request(["client_kind": "frame", "status": "pending", "scope_change": true]).canLink)
        #expect(request(["client_kind": "frame", "status": "expired"]).refusal == "That code ran out. Ask the frame for a new one.")
    }

    @Test func aVirtualFrameOnTheCloud() async throws {
        let (service, cloud) = try await Self.service([
            "/api/frames/virtual": .init(body: """
            {"frame":{"id":"f1","name":"Wall"},"virtual":{"view_url":"https://cloud.frameos.net/v/vf_abc"}}
            """),
        ])
        defer { cloud.stop() }
        let made = try await service.createVirtualFrame(name: " Wall ", width: 800, height: 480)
        #expect(made.frame.id == "f1" && made.viewURL?.absoluteString == "https://cloud.frameos.net/v/vf_abc")
    }

    @Test func aBackendsViewLink() throws {
        let account = Account(kind: .backend, baseURL: try #require(URL(string: "http://frames.local:8989")), email: "a@b.c", projectId: 3)
        let service = FrameOSService(client: APIClient(account: account, credentials: AccountCredentials()))
        let frame = Frame(raw: ["id": 7, "device_config": ["viewToken": "abc_-1"]])
        #expect(service.backendViewURL(frame)?.absoluteString == "http://frames.local:8989/api/frames/7/virtual/page?k=abc_-1")
        #expect(service.backendViewURL(Frame(raw: ["id": 7])) == nil)
    }
}
