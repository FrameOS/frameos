package net.frameos.kit.services

import java.time.Instant
import java.util.UUID
import net.frameos.kit.contracts.BatteryMetric
import net.frameos.kit.contracts.BatteryModel
import net.frameos.kit.contracts.FrameReleases
import net.frameos.kit.contracts.FrameUpdate
import net.frameos.kit.contracts.ReleaseListing
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.mcpTool
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame
import net.frameos.kit.models.LogLine
import net.frameos.kit.models.MetricSample
import net.frameos.kit.models.PendingCommand

suspend fun FrameOsService.frames(): List<Frame> =
    client.get("/api/frames")["frames"].items.mapNotNull { it.obj }.map(::Frame)
        // A backend lists archived frames too; the workspace hides them.
        .filterNot { it.archived }

suspend fun FrameOsService.frame(id: String): Frame =
    client.get(framePath(id))["frame"].obj?.let(::Frame) ?: throw ApiError(0, "The frame did not come back.")

/** Rename: `POST /api/frames/{id} {name}` on both (the cloud takes only `name` there). */
suspend fun FrameOsService.rename(frame: Frame, name: String) {
    client.post(framePath(frame), jsonObject("name" to name))
}

/**
 * Delete the frame from the control plane (the device keeps running). The
 * cloud wants a recent sign-in (`reauth_required`).
 */
suspend fun FrameOsService.delete(frame: Frame) {
    client.call("DELETE", framePath(frame))
}

/** `POST …/event/{name}` with a JSON payload, the canonical event route. */
suspend fun FrameOsService.sendEvent(
    frame: Frame, event: String, payload: Map<String, JsonValue> = emptyMap(),
): ActionOutcome = ActionOutcome.from(client.post(framePath(frame, "/event/${ApiPaths.segment(event)}"), jsonObject(payload)))

suspend fun FrameOsService.render(frame: Frame): ActionOutcome = sendEvent(frame, "render")

/** Restart FrameOS (the runtime): `POST …/restart` on both planes. */
suspend fun FrameOsService.restart(frame: Frame): ActionOutcome = ActionOutcome.from(client.post(framePath(frame, "/restart")))

suspend fun FrameOsService.reboot(frame: Frame): ActionOutcome = ActionOutcome.from(client.post(framePath(frame, "/reboot")))

/** Screen on / off (`turnOn` / `turnOff`; Linux frames). */
suspend fun FrameOsService.setDisplay(frame: Frame, on: Boolean): ActionOutcome = sendEvent(frame, if (on) "turnOn" else "turnOff")

/**
 * The release listing: the newest release and the required upgrade stops the
 * plane knows (docs/upgrade-stops.md).
 */
suspend fun FrameOsService.releaseListing(): ReleaseListing = ReleaseListing(client.get("/api/frames/firmware"))

/**
 * What the plane can update its frames to. A backend deploys the FrameOS it
 * was built with, whatever is newest: its MCP says which that is. It may have
 * no way out to the release listing, and still updates its Pis.
 */
suspend fun FrameOsService.releases(): FrameReleases {
    if (kind == PlaneKind.CLOUD) {
        return releaseListing().let { FrameReleases(kind, it.release, it.upgradeStops) }
    }
    val listing = orNull { releaseListing() }
    val version = client.mcpTool("account_info")["backend_version"].strictString
    return FrameReleases(kind, listing?.release, listing?.upgradeStops.orEmpty(), version)
}

/**
 * "Update FrameOS" / "Update firmware", by the frame's own way to a newer one
 * ([FrameUpdate.verb], the SPA's startFrameUpdate in fleetUpdateLogic.ts).
 */
suspend fun FrameOsService.updateFirmware(frame: Frame): ActionOutcome = when (FrameUpdate.verb(frame, kind)) {
    FrameUpdate.Verb.CLOUD_NOTIFY -> ActionOutcome.from(
        client.post(framePath(frame, "/command"), jsonObject("type" to "notify_update_available")),
        "Update queued. The frame downloads it when it next checks in.",
    )
    FrameUpdate.Verb.EMBEDDED_OTA ->
        ActionOutcome.done(client.post(framePath(frame, "/embedded/firmware/ota"))["message"].string ?: "Update sent to the frame.")
    FrameUpdate.Verb.DEVICE_UPGRADE -> {
        val answer = client.post(framePath(frame, "/device/upgrade"), jsonObject("dry_run" to false), timeoutSeconds = 120)
        ActionOutcome.done(answer["message"].string ?: "Update started on the frame.")
    }
    FrameUpdate.Verb.FULL_DEPLOY -> deploy(frame, full = true)
    null -> throw ApiError(0, "This frame cannot be updated from here.")
}

/**
 * Backend only: send the saved settings and scenes to the frame ("Deploy
 * scenes & settings"). Fast unless the frame was never deployed.
 */
suspend fun FrameOsService.deploy(frame: Frame, full: Boolean = false): ActionOutcome {
    if (kind != PlaneKind.BACKEND) return ActionOutcome.done("Saved.")
    val fast = !full && !frame.lastSuccessfulDeployAt.isNullOrEmpty()
    val path = framePath(frame, if (fast) "/fast_deploy" else "/deploy")
    val query = mapOf("task_id" to "${if (fast) "fast-deploy" else "deploy"}:${frame.id}:${UUID.randomUUID()}")
    try {
        client.post(path, query = query)
    } catch (error: ApiError) {
        if (error.status != 409) throw error
        // A deploy is already queued: the newer one replaces it.
        client.post(path, query = query + ("force" to "true"))
    }
    return ActionOutcome.done(if (fast) "Deploying scenes & settings." else "Deploying FrameOS, scenes & settings.")
}

// region pending commands ("Waiting for the frame")

suspend fun FrameOsService.commands(frame: Frame): List<PendingCommand> =
    client.get(framePath(frame, "/commands"))["commands"].items.mapNotNull { it.obj }.map(::PendingCommand)

suspend fun FrameOsService.cancelCommand(frame: Frame, command: PendingCommand) {
    client.call("DELETE", framePath(frame, "/commands/${ApiPaths.segment(command.id)}"))
}

// endregion
// region logs and metrics

suspend fun FrameOsService.logs(frame: Frame, afterId: Int? = null, limit: Int? = null): List<LogLine> {
    val query = mapOf("after_id" to afterId?.toString(), "limit" to limit?.toString()?.takeIf { kind == PlaneKind.CLOUD })
    return client.get(framePath(frame, "/logs"), query)["logs"].items.mapNotNull { it.obj }.map(::LogLine)
}

suspend fun FrameOsService.metrics(frame: Frame): List<MetricSample> =
    client.get(framePath(frame, "/metrics"))["metrics"].items.mapNotNull { it.obj }.map(::MetricSample)

/**
 * The battery sheet's history (the SPA's frameBatteryLogic): the last two
 * weeks of samples, at most 1000, oldest first. Both planes serve it.
 */
suspend fun FrameOsService.batteryHistory(frame: Frame, now: Long = System.currentTimeMillis()): List<BatteryMetric> {
    val query = mapOf(
        "limit" to BatteryModel.HISTORY_LIMIT.toString(),
        "since" to Instant.ofEpochMilli(now - BatteryModel.HISTORY_WINDOW_MS).toString(),
    )
    return client.get(framePath(frame, "/metrics/recent"), query)["metrics"].items.mapNotNull { it.obj }
        .map { MetricSample(it).batteryMetric }
}

/** A handful of the frame's newest samples, however old: its charge where the row carries none (a backend's; the SPA's `newestMetrics`). */
suspend fun FrameOsService.newestMetrics(frame: Frame): List<BatteryMetric> =
    client.get(framePath(frame, "/metrics/recent"), mapOf("limit" to "10"))["metrics"].items.mapNotNull { it.obj }
        .map { MetricSample(it).batteryMetric }

/** Ask the frame for a fresh metrics sample (`metrics` event). */
suspend fun FrameOsService.requestMetrics(frame: Frame) {
    sendEvent(frame, "metrics")
}

// endregion
// region images

/**
 * The frame's current picture. [fresh]: ask the frame (the cloud waits up to
 * 25 s for it); otherwise the cached copy, at once.
 */
suspend fun FrameOsService.frameImage(frame: Frame, fresh: Boolean = false): ByteArray = client.bytes(
    framePath(frame, "/image"), mapOf("t" to if (fresh) System.currentTimeMillis().toString() else "-1"),
    timeoutSeconds = if (fresh) 45 else 30,
).bytes

/** The scene id is a path on both planes (`system/index`). */
suspend fun FrameOsService.sceneImage(frame: Frame, sceneId: String, thumb: Boolean = true): ByteArray = client.bytes(
    framePath(frame, "/scene_images/${ApiPaths.encodePath(sceneId)}"), mapOf("thumb" to if (thumb) "1" else null),
    timeoutSeconds = 30,
).bytes

// endregion

/** The answer, or null when the plane refused or did not answer: for what the caller can do without. */
internal inline fun <T> orNull(call: () -> T): T? =
    try {
        call()
    } catch (_: ApiError) {
        null
    }
