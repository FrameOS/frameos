package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictString

/**
 * A scene that is one app (docs/scene-apps.md): `"app": "<key>"` naming an
 * object entry of the scene's own `apps`, and no nodes. The SPA's
 * `frontend/src/utils/sceneApp.ts` `sceneAppKey`, pinned by
 * docs/scene-app-fixtures.json (`key`).
 */
object SceneApp {
    /** The key of the app a scene is, "" for a scene of nodes (or anything else). */
    fun key(scene: JsonValue?): String =
        scene["app"].strictString?.takeIf { scene["nodes"].items.isEmpty() && scene["apps"][it].obj != null }.orEmpty()
}
