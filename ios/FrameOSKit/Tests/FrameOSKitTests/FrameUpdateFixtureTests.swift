import Foundation
import Testing
@testable import FrameOSKit

/// The iOS runner of docs/frame-update-fixtures.json (the SPA's is
/// cloud/apps/auth-web/src/test/shared-spa/frame-update-fixtures.test.ts),
/// and what the app says from it.
@Suite struct FrameUpdateFixtureTests {
    struct Case {
        var name: String
        var plane: PlaneKind
        var target: String?
        var frame: Frame
        var expect: JSONValue
    }

    func cases(_ fixtures: JSONValue, _ section: String) throws -> [Case] {
        let rows = try #require(fixtures[section]?.arrayValue)
        #expect(rows.count > 3)
        return try rows.map { row in
            let plane = try #require(PlaneKind(rawValue: row["plane"]?.stringValue ?? ""))
            return Case(name: "\(section): \(row["name"]?.stringValue ?? "?")", plane: plane, target: target(fixtures, plane),
                        frame: Frame(raw: row["frame"]?.objectValue ?? [:]), expect: row["expect"] ?? .null)
        }
    }

    func target(_ fixtures: JSONValue, _ plane: PlaneKind) -> String? {
        fixtures[plane == .cloud ? "latestRelease" : "backendVersion"]?.stringValue
    }

    @Test func frameUpdateCorpus() throws {
        let fixtures = try RepoFixtures.json("docs/frame-update-fixtures.json")
        let now = try #require(FrameTime.parse(fixtures["now"]?.stringValue))

        for kase in try cases(fixtures, "verb") {
            #expect(FrameUpdate.verb(kase.frame, plane: kase.plane)?.rawValue == kase.expect.stringValueIfString, "\(kase.name)")
        }
        for kase in try cases(fixtures, "inFlight") {
            #expect(FrameUpdate.inFlight(kase.frame, now: now) == kase.expect.boolValue, "\(kase.name)")
        }
        for kase in try cases(fixtures, "pending") {
            let pending = FrameUpdate.pending(kase.frame, plane: kase.plane, target: kase.target)
            #expect(pending?.from == kase.expect["from"]?.stringValue, "\(kase.name)")
            #expect(pending?.to == kase.expect["to"]?.stringValue, "\(kase.name)")
        }
        for kase in try #require(fixtures["updateAll"]?.arrayValue) {
            let name = kase["name"]?.stringValue ?? "?"
            let plane = try #require(PlaneKind(rawValue: kase["plane"]?.stringValue ?? ""))
            let releases = FrameReleases(plane: plane, release: fixtures["latestRelease"]?.stringValue,
                                         stops: UpgradeStops.parse(.object(["stops": kase["stops"] ?? .array([])])),
                                         backendVersion: fixtures["backendVersion"]?.stringValue)
            let frames = (kase["frames"]?.arrayValue ?? []).map { Frame(raw: $0.objectValue ?? [:]) }
            let waiting = releases.needing(frames, now: now)
            #expect(waiting.map(\.id) == kase["expect"]?["ids"]?.arrayValue?.compactMap(\.stringValue), "\(name)")
            #expect(releases.updateAllTitle(waiting) == kase["expect"]?["title"]?.stringValue, "\(name)")
        }
    }

    @Test func nothingIsOfferedBeforeThePlaneAnswered() {
        let behind = Frame(raw: ["id": "a", "frameos_version": "2026.12.1", "connected": true])
        #expect(FrameReleases(plane: .cloud).offer(behind) == nil)
        #expect(FrameReleases(plane: .cloud).needing([behind]).isEmpty)
        let pi = Frame(raw: ["id": 1, "last_successful_deploy": ["frameos_version": "2026.12.1"]])
        #expect(FrameReleases(plane: .backend, release: "v2026.12.3").offer(pi) == nil)
    }

    /// The frame page names what the update installs: the newest release,
    /// but for a full deploy, which brings the backend's own version.
    @Test func offerNamesWhatIsInstalled() throws {
        let backend = FrameReleases(plane: .backend, release: "v2026.12.3", backendVersion: "2026.12.2")
        let deployed: JSONValue = ["frameos_version": "2026.12.1"]
        let pi = try #require(backend.offer(Frame(raw: ["id": 1, "last_successful_deploy": deployed])))
        #expect(pi == FrameReleases.Offer(verb: .fullDeploy, from: "2026.12.1", to: "2026.12.2", notice: nil))
        let board = try #require(backend.offer(Frame(raw: ["id": 2, "mode": "embedded", "embedded": ["platform": "esp32-s3"],
                                                           "last_successful_deploy": deployed])))
        #expect(board == FrameReleases.Offer(verb: .embeddedOta, from: "2026.12.1", to: "2026.12.3", notice: nil))

        let stops = [UpgradeStop(version: "2026.12.2", components: ["linux"], reason: "Moves the state folder.")]
        let cloud = FrameReleases(plane: .cloud, release: "v2026.12.3", stops: stops)
        let stopped = try #require(cloud.offer(Frame(raw: ["id": "a", "frameos_version": "2026.12.1", "hardware": ["platform": "buildroot"]])))
        #expect(stopped.to == "2026.12.3")
        #expect(stopped.notice == "This update installs FrameOS 2026.12.2 first: it has to run before anything newer. Moves the state folder. Update again once it runs to get 2026.12.3.")
    }
}
