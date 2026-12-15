package net.frameos.kit.services

import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame

// What only FrameOS Cloud has for a frame (docs/api-triality.md "The fourth
// plane"): confirming a claimed frame, the scenes a frame brought with it,
// local network access (docs/lan-access.md) and the frame's two link switches.
// Each is the route the SPA calls for it.

/** A frame enrolled with a claim token waits for its owner: `POST …/confirm`. */
suspend fun FrameOsService.confirmFrame(frame: Frame) {
    client.post(framePath(frame, "/confirm"))
}

data class DeviceScenes(val count: Int, val names: List<String>)

/**
 * The scenes a frame ran before it joined (`GET …/device-scenes`), when there
 * are some to import (the SPA's CloudDeviceScenesBanner).
 */
suspend fun FrameOsService.deviceScenes(frame: Frame): DeviceScenes? {
    if (kind != PlaneKind.CLOUD) return null
    val summary = client.get(framePath(frame, "/device-scenes"))["device_scenes"]
    if (summary["status"].string != "ready") return null
    val names = summary["scenes"].items.mapNotNull { it["name"].string }
    return DeviceScenes(summary["scene_count"].int ?: names.size, names).takeIf { it.count > 0 }
}

/** Import them into the account and the frame's list, or leave them. */
suspend fun FrameOsService.resolveDeviceScenes(frame: Frame, importThem: Boolean): ActionOutcome {
    val answer = client.post(
        framePath(frame, "/device-scenes"), jsonObject("action" to if (importThem) "import" else "dismiss"), timeoutSeconds = 120,
    )
    if (!importThem) return ActionOutcome.done("Left as they are.")
    val count = answer["imported"].items.size + answer["reused"].items.size
    return ActionOutcome.done("Imported $count scene${if (count == 1) "" else "s"}.")
}

/** Local network access as the frame reports it (`lan_access`); null when its firmware does not say. */
fun FrameOsService.lanAccess(frame: Frame): Boolean? = if (kind == PlaneKind.CLOUD) frame["lan_access"].strictBool else null

/**
 * Ask the frame to draw the six-digit code. true: it shows it now; false:
 * queued for a frame that is asleep or offline.
 */
suspend fun FrameOsService.showLanAccessCode(frame: Frame): Boolean =
    client.post(framePath(frame, "/lan_access/challenge"), jsonObject(), timeoutSeconds = 45)["status"].string != "queued"

/** Turn it on (with the code from the panel) or off (no code needed). */
suspend fun FrameOsService.setLanAccess(frame: Frame, enabled: Boolean, code: String? = null): ActionOutcome {
    val body = if (code.isNullOrEmpty()) jsonObject("enabled" to enabled) else jsonObject("enabled" to enabled, "code" to code)
    val answer = client.post(framePath(frame, "/lan_access"), body, timeoutSeconds = 45)
    if (answer["status"].string == "queued") return ActionOutcome.queued("Queued. The frame changes it when it next checks in.")
    return ActionOutcome.done("Local network access is ${if (enabled) "on" else "off"}.")
}

/** Whether the frame may read the account's API keys (`service_settings_enabled`). */
suspend fun FrameOsService.setServiceSettings(frame: Frame, enabled: Boolean) {
    client.post(framePath(frame, "/service-settings/enabled"), jsonObject("enabled" to enabled))
}

/** Whether the frame sends its logs and metrics (`telemetry_enabled`). */
suspend fun FrameOsService.setTelemetry(frame: Frame, enabled: Boolean) {
    client.post(framePath(frame, "/telemetry/enabled"), jsonObject("enabled" to enabled))
}
