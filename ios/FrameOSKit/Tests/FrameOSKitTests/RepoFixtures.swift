import Foundation
@testable import FrameOSKit

/// The repo's shared corpora live in docs/: the tests read them straight
/// from the checkout, the way every other plane's runner does, so a corpus
/// change reaches the Swift ports without a copy.
enum RepoFixtures {
    static var repoRoot: URL {
        // ios/FrameOSKit/Tests/FrameOSKitTests/<file> → the repo root.
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    static func json(_ relativePath: String) throws -> JSONValue {
        let data = try Data(contentsOf: repoRoot.appendingPathComponent(relativePath))
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }

    /// A template's scenes as a plane takes them: in the repo its scenes.json
    /// names each file of an app by its path beside it (repo/README.md).
    static func scenes(_ relativePath: String) throws -> JSONValue {
        let folder = repoRoot.appendingPathComponent(relativePath).deletingLastPathComponent()
        let scenes = try json(relativePath).arrayValue ?? []
        return .array(try scenes.map { scene in
            guard var object = scene.objectValue, let apps = object["apps"]?.objectValue else { return scene }
            object["apps"] = .object(try apps.mapValues { app in
                guard var entry = app.objectValue, let sources = entry["sources"]?.objectValue else { return app }
                entry["sources"] = .object(try sources.mapValues { source in
                    guard let path = source.stringValue, path.hasPrefix("./"), !path.contains("\n") else { return source }
                    return .string(try String(contentsOf: folder.appendingPathComponent(String(path.dropFirst(2))), encoding: .utf8))
                })
                return .object(entry)
            })
            return .object(object)
        })
    }

    static func data(_ relativePath: String) throws -> Data {
        try Data(contentsOf: repoRoot.appendingPathComponent(relativePath))
    }
}
