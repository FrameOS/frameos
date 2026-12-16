package net.frameos.kit.services

import java.time.ZoneId
import net.frameos.kit.contracts.AdoptFrame
import net.frameos.kit.contracts.ServerAddress
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.jsonArray
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

// Adding a frame from the app: linking one that already runs to FrameOS Cloud
// by the code it shows, adopting one into a self-hosted backend, and a virtual
// frame on either. Each is the route the web's Add frame calls
// (docs/mobile-apps.md); flashing a board and an SD card stay on the web. What
// the forms decide is contracts/AddFrame.kt; the iOS kit's twin is
// Services/AddFrameService.swift.

/**
 * Who asks to be linked with a code (`GET /api/device/request`). What it says
 * of itself is its own word: the code on its screen is the proof.
 */
data class DeviceLinkRequest(
    val code: String,
    val name: String,
    /** A frame, or a whole FrameOS backend that connects to the cloud. */
    val isFrame: Boolean,
    /** A frame already linked that asks for other features: no new frame comes of it. */
    val isScopeChange: Boolean,
    /** Its address on its own network, as it reported it. */
    val localOrigin: String?,
    val status: String,
) {
    /** A frame that waits for its owner, the one thing the app approves. */
    val canLink: Boolean get() = isFrame && !isScopeChange && status == "pending"

    /** Why there is nothing to approve here (null: there is). */
    val refusal: String?
        get() = when {
            status == "approved" -> ApiError.words("device_request_approved")
            status == "denied" -> ApiError.words("device_request_denied")
            status == "expired" -> ApiError.words("device_request_expired")
            !isFrame -> "That code is from a FrameOS backend, not a frame. Connect a backend on the web."
            isScopeChange -> "This frame is linked already and asks for other features. Approve those on the web."
            else -> null
        }

    companion object {
        fun of(answer: JsonValue, typed: String): DeviceLinkRequest {
            val isFrame = answer["client_kind"].string == "frame"
            return DeviceLinkRequest(
                code = answer["user_code"].string ?: typed,
                name = answer["public_display_name"].string?.ifEmpty { null } ?: if (isFrame) "FrameOS frame" else "FrameOS backend",
                isFrame = isFrame,
                isScopeChange = answer["scope_change"].bool == true,
                localOrigin = answer["local_origin"].string,
                status = answer["status"].string.orEmpty(),
            )
        }
    }
}

/** A virtual frame just made, and the link that shows its picture. Anyone with the link sees it. */
data class NewVirtualFrame(val frame: Frame, val viewUrl: String?)

/** Who waits with this code. */
suspend fun FrameOsService.deviceLinkRequest(code: String): DeviceLinkRequest =
    DeviceLinkRequest.of(client.get("/api/device/request", mapOf("user_code" to code)), code)

/**
 * Link the frame to this account (the cloud asks for a recent sign-in:
 * `reauth_required`). The frame enrolls itself at its next look, seconds later.
 */
suspend fun FrameOsService.approveDeviceLink(request: DeviceLinkRequest) {
    client.post("/api/device/authorize", jsonObject("user_code" to request.code))
}

suspend fun FrameOsService.denyDeviceLink(request: DeviceLinkRequest) {
    client.post("/api/device/deny", jsonObject("user_code" to request.code))
}

/** The address a new frame is told this backend at. */
suspend fun FrameOsService.newFrameServerHost(): String =
    ServerAddress.newFrameServerHost(account.baseUrl, orNull { serviceSettings() }?.get("defaults"))

/**
 * Take over a frame that runs on its own (`POST /api/frames/adopt`). The
 * backend waits for an ESP32 to restart and hand over its scenes.
 */
suspend fun FrameOsService.adoptFrame(adoption: AdoptFrame): Frame =
    addedFrame(client.post("/api/frames/adopt", adoption.requestBody, timeoutSeconds = 180))

/**
 * A frame with no hardware: the plane renders its scenes and shows the picture
 * at a link. [colorMode] is a backend's alone.
 */
suspend fun FrameOsService.createVirtualFrame(
    name: String, width: Int, height: Int, colorMode: String? = null, timeZone: String = ZoneId.systemDefault().id,
): NewVirtualFrame {
    if (kind == PlaneKind.CLOUD) {
        val body = jsonObject("width" to width, "height" to height, "timezone" to timeZone).entries
        val named = if (name.isBlank()) body else body + ("name" to JsonValue.Str(name.trim()))
        val answer = client.post("/api/frames/virtual", jsonObject(named))
        return NewVirtualFrame(addedFrame(answer), answer["virtual"]["view_url"].string)
    }
    // The SPA's setVirtualInstallValues (scenes/frames/NewFrame.tsx), then the
    // size through the frame's own save: the create route takes none.
    val made = addedFrame(
        client.post(
            "/api/frames/new",
            jsonObject(
                "mode" to "embedded", "platform" to "virtual", "device" to "virtual", "frame_host" to "", "gpio_buttons" to jsonArray(),
                "name" to name.trim().ifEmpty { "Virtual frame" }, "server_host" to newFrameServerHost(),
                "device_config" to (colorMode?.let { jsonObject("colorMode" to it) } ?: jsonObject()),
            ),
        ),
    )
    client.post(framePath(made), jsonObject("width" to width, "height" to height))
    val frame = frame(made.id)
    return NewVirtualFrame(frame, backendViewUrl(frame))
}

/**
 * A backend's page of a virtual frame's picture, for any browser that has the
 * link (the SPA's `virtualPageUrl`): the token in it shows the picture and
 * opens nothing else.
 */
internal fun FrameOsService.backendViewUrl(frame: Frame): String? {
    val token = frame.deviceConfig["viewToken"].string?.ifEmpty { null } ?: return null
    // Not `client.url`: this route is open to anyone with the token, outside the project's paths.
    return account.baseUrl.newBuilder().addPathSegments("api/frames").addPathSegment(frame.id).addPathSegments("virtual/page")
        .addQueryParameter("k", token).build().toString()
}

private fun addedFrame(answer: JsonValue): Frame =
    answer["frame"].obj?.let(::Frame) ?: throw ApiError(0, "The frame did not come back.")
