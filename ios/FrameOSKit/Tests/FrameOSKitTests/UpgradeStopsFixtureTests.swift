import Foundation
import Testing
@testable import FrameOSKit

/// The iOS runner of docs/upgrade-stops-fixtures.json (docs/upgrade-stops.md):
/// the same cases the backend, the Linux runtime and the SPA replay, and the
/// `notice` the app shows before an update, word for word the SPA's.
@Suite struct UpgradeStopsFixtureTests {
    func stops(_ value: JSONValue?) -> [UpgradeStop] {
        UpgradeStops.parse(.object(["stops": value ?? .array([])]))
    }

    func json(_ stops: [UpgradeStop]) -> JSONValue {
        .array(stops.map {
            .object([
                "version": .string($0.version),
                "components": .array($0.components.map { .string($0) }),
                "reason": .string($0.reason),
            ])
        })
    }

    @Test func nextCases() throws {
        let fixtures = try RepoFixtures.json("docs/upgrade-stops-fixtures.json")
        let cases = try #require(fixtures["next"]?.arrayValue)
        #expect(cases.count > 10)
        for kase in cases {
            let table = stops(kase["stops"])
            let from = kase["from"]?.stringValue, to = kase["to"]?.stringValue ?? ""
            let component = kase["component"]?.stringValue ?? ""
            #expect(UpgradeStops.next(from, to, component: component, stops: table) == kase["next"]?.stringValue,
                    "\(kase["name"]?.stringValue ?? "")")
            let between = UpgradeStops.between(from, to, component: component, stops: table).map(\.version)
            #expect(between == (kase["between"]?.arrayValue ?? []).compactMap(\.stringValue),
                    "\(kase["name"]?.stringValue ?? "")")
        }
    }

    @Test func mergeAndParseCases() throws {
        let fixtures = try RepoFixtures.json("docs/upgrade-stops-fixtures.json")
        for kase in try #require(fixtures["merge"]?.arrayValue) {
            let merged = UpgradeStops.merge(stops(kase["a"]), stops(kase["b"]))
            #expect(json(merged) == kase["merged"], "\(kase["name"]?.stringValue ?? "")")
        }
        for kase in try #require(fixtures["parse"]?.arrayValue) {
            #expect(json(UpgradeStops.parse(kase["document"])) == kase["stops"], "\(kase["name"]?.stringValue ?? "")")
        }
    }

    @Test func noticeCases() throws {
        let fixtures = try RepoFixtures.json("docs/upgrade-stops-fixtures.json")
        let cases = try #require(fixtures["notice"]?.arrayValue)
        #expect(cases.count > 5)
        for kase in cases {
            let expected: String? = kase["notice"]?.isNull == false ? kase["notice"]?.stringValue : nil
            let notice = UpgradeStops.notice(kase["from"]?.stringValue, kase["to"]?.stringValue,
                                             component: kase["component"]?.stringValue ?? "",
                                             stops: stops(kase["stops"]))
            #expect(notice == expected, "\(kase["name"]?.stringValue ?? "")")
        }
    }

    @Test func aReleaseListingCarriesTheTable() throws {
        // GET /api/frames/firmware on both planes: `release` and `upgrade_stops`.
        let listing: JSONValue = .object([
            "release": .string("v2027.2.1"),
            "upgrade_stops": .array([.object([
                "version": .string("2026.12.1"),
                "components": .array([.string("esp32")]),
                "reason": .string("Moves the state partition to its new layout."),
            ])]),
        ])
        let release = ReleaseListing(listing)
        #expect(release.release == "v2027.2.1")
        #expect(release.upgradeStops.map(\.version) == ["2026.12.1"])
        #expect(ReleaseListing(.object([:])).upgradeStops.isEmpty)
    }
}
