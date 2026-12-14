package net.frameos.kit.services

import net.frameos.kit.core.Account
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.models.Frame

/**
 * Everything the app asks a control plane, as one value per signed-in account.
 * Each function (an extension, one file per area of the workspace) calls the
 * route the SPA calls for the same action, and where the planes differ the
 * branch is there, commented with the SPA file that makes the same choice.
 * docs/mobile-apps.md lists every action and its route on both planes.
 */
class FrameOsService(val client: ApiClient) {
    val kind: PlaneKind get() = client.kind
    val account: Account get() = client.account
}

internal fun framePath(frameId: String, rest: String = "") = "/api/frames/${ApiPaths.segment(frameId)}$rest"

internal fun framePath(frame: Frame, rest: String = "") = framePath(frame.id, rest)
