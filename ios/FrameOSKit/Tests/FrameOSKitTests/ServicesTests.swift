import Testing
@testable import FrameOSKit

/// The iOS runner of docs/service-key-fixtures.json.
@Suite struct ServicesTests {
    @Test func names() throws {
        let cases = try #require(try RepoFixtures.json("docs/service-key-fixtures.json")["names"]?.arrayValue)
        #expect(!cases.isEmpty)
        for kase in cases {
            let name = kase["name"]?.stringValue ?? ""
            let found = Services.ownKeyName(name)
            #expect(found?.service == kase["service"]?.stringValue, "\(name)")
            #expect(found?.field == kase["field"]?.stringValue, "\(name)")
        }
    }

    @Test func services() {
        let settings: [String: JSONValue] = [
            "todoist": .object(["token": .string("td")]), "plex": .object([:]), "ssh_keys": .object(["keys": .array([])]),
            "openAI": .object(["backendApiKey": .string("sk")]), "unsplash": .object(["accessKey": .string("u")]),
        ]
        // A key only the control plane uses gives its service no section.
        #expect(Services.withKeys(settings) == ["unsplash", "todoist"])
        #expect(Services.fields("todoist", in: settings).map(\.label) == ["todoist.token"])
        #expect(Services.grantable(settings) == KnownService.all.map(\.id) + ["plex", "todoist"])
    }
}
