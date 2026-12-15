import Foundation
import Testing
@testable import FrameOSKit

enum KeychainProbe {
    static let works: Bool = {
        let key = "test.\(UUID().uuidString)"
        Keychain.save(Data("x".utf8), for: key)
        defer { Keychain.delete(key) }
        return Keychain.load(key) == Data("x".utf8)
    }()
}

/// Confirming it is you on the web (`cloudFinishWebSignIn(expecting:)`): what
/// the Keychain holds for the account after it. Skipped where there is no
/// Keychain to write to.
@Suite(.serialized, .enabled(if: KeychainProbe.works, "no Keychain here")) struct CloudReauthTests {
    /// The session the account has before it is asked to confirm.
    let mine = StoredCookie(HTTPCookie(properties: [.name: "session", .value: "mine", .domain: "127.0.0.1", .path: "/"])!)
    let callback = URL(string: "frameos://sign-in?code=c&state=s1")!

    func signedIn(at cloud: URL) -> Account {
        let account = Account(kind: .cloud, baseURL: cloud, email: "me@example.com")
        AccountCredentials(cookies: [mine]).save(accountId: account.id)
        return account
    }

    /// The browser was signed in as someone else: refused, and the account
    /// still has its own session after a relaunch.
    @Test func anotherAccountsSessionIsNotKept() async throws {
        let cloud = try StandInCloud([
            "/api/auth/app/token": .init(body: #"{"email":"other@example.com"}"#, cookie: "session=other; Path=/; HttpOnly"),
            "/api/auth/logout": .init(body: "{}"),
        ])
        let address = try await cloud.start()
        defer { cloud.stop() }
        let account = signedIn(at: address)
        defer { AccountCredentials.delete(accountId: account.id) }

        do {
            _ = try await AuthService.cloudFinishWebSignIn(CloudWebSignIn(baseURL: address, reauth: true, state: "s1"),
                                                           callback: callback, expecting: account)
            Issue.record("took another account's session")
        } catch let error as APIError {
            #expect(error.code == "other_account", "\(error.code): \(error.message)")
        }
        #expect(AccountCredentials.load(accountId: account.id)?.cookies == [mine])
    }

    /// The same account: the fresh session takes the old one's place, under
    /// the same account.
    @Test func theAccountsOwnSessionIsReplaced() async throws {
        let cloud = try StandInCloud([
            "/api/auth/app/token": .init(body: #"{"email":"ME@example.com"}"#, cookie: "session=fresh; Path=/; HttpOnly"),
            "/api/account/security": .init(body: #"{"email":"me@example.com"}"#),
        ])
        let address = try await cloud.start()
        defer { cloud.stop() }
        let account = signedIn(at: address)
        defer { AccountCredentials.delete(accountId: account.id) }

        let (confirmed, client) = try await AuthService.cloudFinishWebSignIn(
            CloudWebSignIn(baseURL: address, reauth: true, state: "s1"), callback: callback, expecting: account)
        #expect(confirmed.id == account.id)
        #expect(client.account.id == account.id)
        #expect(client.cookies().map(\.value) == ["fresh"])
        #expect(AccountCredentials.load(accountId: account.id)?.cookies.map(\.value) == ["fresh"])
    }

    /// The client the fresh session replaced, let go before its session is
    /// ended (`AppModel.adoptSession`): what it still sends afterwards (a
    /// retry that captured it, a picture loading) writes nothing over the
    /// fresh session, and the 401 it gets does not sign the account out.
    @Test func theClientItReplacedKeepsNothing() async throws {
        let cloud = try StandInCloud([
            "/api/auth/app/token": .init(body: #"{"email":"me@example.com"}"#, cookie: "session=fresh; Path=/; HttpOnly"),
            "/api/account/security": .init(body: #"{"email":"me@example.com"}"#),
            "/api/auth/logout": .init(body: "{}", cookie: "session=; Path=/; Max-Age=0"),
            "/api/frames": .init(body: #"{"error":"unauthorized"}"#, status: 401),
        ])
        let address = try await cloud.start()
        defer { cloud.stop() }
        let account = signedIn(at: address)
        defer { AccountCredentials.delete(accountId: account.id) }
        let old = APIClient(account: account, credentials: AccountCredentials.load(accountId: account.id) ?? AccountCredentials())
        let signedOut = Flag()
        old.onUnauthorized = { signedOut.raise() }

        _ = try await AuthService.cloudFinishWebSignIn(CloudWebSignIn(baseURL: address, reauth: true, state: "s1"),
                                                       callback: callback, expecting: account)
        old.retire()
        await AuthService.endCloudSession(old)
        await #expect(throws: APIError.self) { try await old.get("/api/frames") }

        #expect(AccountCredentials.load(accountId: account.id)?.cookies.map(\.value) == ["fresh"])
        #expect(!signedOut.raised)
    }
}

final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var raised: Bool { lock.withLock { value } }
    func raise() { lock.withLock { value = true } }
}
