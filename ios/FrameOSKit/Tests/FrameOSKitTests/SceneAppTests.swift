import Foundation
import Testing
@testable import FrameOSKit

/// The iOS runner of docs/scene-app-fixtures.json's `key` section: which
/// scenes are one app (docs/scene-apps.md).
@Suite struct SceneAppTests {
    @Test func keyCorpus() throws {
        let fixtures = try RepoFixtures.json("docs/scene-app-fixtures.json")
        let cases = try #require(fixtures["key"]?.arrayValue)
        #expect(cases.count > 3)
        for kase in cases {
            #expect(SceneApp.key(kase["scene"]) == (kase["app"]?.stringValueIfString ?? ""), "\(kase)")
        }
    }
}
