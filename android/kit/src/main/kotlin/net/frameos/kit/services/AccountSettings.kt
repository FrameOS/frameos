package net.frameos.kit.services

import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj

/** The account's API keys (masked), by group (`/api/settings`, both planes). */
suspend fun FrameOsService.serviceSettings(): Map<String, JsonValue> = client.get("/api/settings").obj.orEmpty()

/** Save one group of API keys. A masked value posted back keeps the stored key. */
suspend fun FrameOsService.saveServiceSettings(group: String, values: Map<String, JsonValue>) {
    client.post("/api/settings", jsonObject(group to values))
}

/** Who is signed in, and (cloud) the plan and quotas. */
suspend fun FrameOsService.accountSummary(): JsonValue =
    client.get(if (kind == PlaneKind.CLOUD) "/api/account/usage" else "/api/user")

/**
 * Whether the cloud account has a password: deleting it asks for that; one
 * without (Google, passkeys) confirms it is you and types its email.
 */
suspend fun FrameOsService.cloudAccountHasPassword(): Boolean = client.get("/api/account/security")["has_password"].bool == true

/**
 * `POST /api/account/delete`: the cloud erases the account with its frames'
 * links, scenes, photos and keys (a paid plan is cancelled first). Both stores
 * ask for deletion in the app.
 */
suspend fun FrameOsService.deleteCloudAccount(password: String?, confirmEmail: String) {
    val proof = if (password.isNullOrEmpty()) emptyMap() else jsonObject("password" to password).entries
    client.post("/api/account/delete", jsonObject(proof + ("confirmEmail" to JsonValue.Str(confirmEmail))))
}

/**
 * `POST /api/store/scenes/{id}/report {reason}`: the store's report queue, for
 * content other people made.
 */
suspend fun FrameOsService.reportStoreScene(storeSceneId: String, reason: String) {
    client.post("/api/store/scenes/${ApiPaths.segment(storeSceneId)}/report", jsonObject("reason" to reason))
}
