import Foundation

/// A scene that is one app (docs/scene-apps.md): `"app": "<key>"` naming an
/// object entry of the scene's own `apps`, and no nodes. The SPA's
/// `frontend/src/utils/sceneApp.ts` `sceneAppKey`, pinned by
/// docs/scene-app-fixtures.json (`key`), which `SceneAppTests` replays.
public enum SceneApp {
    /// The key of the app a scene is, "" for a scene of nodes (or anything else).
    public static func key(_ scene: JSONValue?) -> String {
        guard let scene, scene.objectValue != nil,
              let app = scene["app"]?.stringValueIfString, !app.isEmpty else { return "" }
        if let nodes = scene["nodes"]?.arrayValue, !nodes.isEmpty { return "" }
        guard scene["apps"]?[app]?.objectValue != nil else { return "" }
        return app
    }
}
