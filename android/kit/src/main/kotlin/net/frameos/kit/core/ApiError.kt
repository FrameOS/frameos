package net.frameos.kit.core

/**
 * What a control plane answered when it said no, or that it did not answer
 * (status 0). Both planes send JSON errors: the cloud
 * `{"error": "<snake_code>", ...}`, the backend FastAPI's `{"detail": "..."}`
 * (or a list of validation errors). [message] is a sentence a person can read.
 */
class ApiError(
    val status: Int,
    override val message: String,
    /** The cloud's error code (`login_required`, `frame_not_active`, ...), [NETWORK] for no answer, or "". */
    val code: String = "",
    /** The whole JSON body, when there was one. */
    val body: JsonValue? = null,
    /** Seconds to wait (429 `Retry-After`, or `retry_after` in the body). */
    val retryAfter: Double? = null,
    cause: Throwable? = null,
) : Exception(message, cause) {
    /** Signed out: the session expired or was revoked. */
    val isUnauthorized: Boolean get() = status == 401

    /** The cloud's sudo mode: a recent sign-in is needed for this action. */
    val needsReauth: Boolean get() = code == "reauth_required"

    companion object {
        /** The request never got an answer: no network, no such host, a refused or broken connection. */
        const val NETWORK = "network"

        fun from(status: Int, data: ByteArray, retryAfterHeader: String? = null): ApiError {
            val text = data.toString(Charsets.UTF_8)
            val body = JsonValue.parseOrNull(text)
            val code = body["error"].strictString.orEmpty().ifEmpty { if (status == 401) "login_required" else "" }
            val detail = body["detail"]
            var message = detail.strictString ?: detail.items.mapNotNull { it["msg"].string }.joinToString("; ")
            if (message.isEmpty()) message = body["message"].strictString.orEmpty()
            if (message.isEmpty() && code == "cloud_rendered_frame_quota_exceeded") {
                message = cloudRenderedQuotaWords(body["max_cloud_rendered_frames"].int ?: 0)
            }
            if (message.isEmpty()) message = words(code)
            if (message.isEmpty() && code.isNotEmpty()) {
                // A code without words of our own: the code, in words.
                message = code.replace('_', ' ').replaceFirstChar(Char::uppercaseChar) + "."
            }
            if (message.isEmpty() && body == null && text.isNotEmpty() && text.length < 300 && !text.startsWith("<")) {
                message = text
            }
            if (message.isEmpty()) message = "The server answered with an error ($status)."
            return ApiError(
                status, message, code, body, body["retry_after"].double ?: retryAfterHeader?.trim()?.toDecimalOrNull(),
            )
        }

        /**
         * The plan's cloud-rendered frames are all in use: a virtual frame, or
         * "Render scenes: On FrameOS Cloud" (the SPA's cloudFrameApi.ts words,
         * which go on to a larger plan: an app in a store does not).
         */
        private fun cloudRenderedQuotaWords(max: Int): String =
            if (max > 0) {
                "Your plan renders $max frame${if (max == 1) "" else "s"} on FrameOS Cloud, and all of them are in use. " +
                    "Free one up first."
            } else {
                "Your plan has no frames rendered on FrameOS Cloud."
            }

        /** Plain words for the cloud's codes a person meets in the app. */
        internal fun words(code: String): String = when (code) {
            "login_required" -> "You are signed out. Sign in again."
            "invalid_credentials" -> "That email and password do not match."
            "invalid_code" -> "That code is not right. Try the newest one."
            "sign_in_expired" -> "The sign-in took too long. Start again."
            "invalid_grant" -> "That sign-in took too long or was already used. Try again."
            "invalid_confirmation" -> "Type the account's email address exactly as it is."
            "superadmin_cannot_self_delete" -> "An administrator account cannot delete itself. Hand the role over first."
            "email_unverified" -> "Confirm your email address first: we sent you a link."
            "rate_limited" -> "Too many requests. Wait a moment and try again."
            "frame_not_active" -> "This frame is not active."
            "frame_offline" -> "The frame is offline or asleep. Try again when it is back."
            "frame_unreachable" -> "The frame did not answer in time."
            "frame_update_required" -> "This needs a newer FrameOS on the frame."
            "settings_need_newer_firmware" -> "This setting needs a newer FrameOS on the frame."
            "setting_not_allowed" -> "This frame does not take one of these settings."
            "reauth_required" -> "Confirm it is you to do this."
            "read_only_token" -> "This sign-in can only read."
            "too_many_scenes" -> "This frame has as many scenes as it can."
            "frame_has_own_scenes" -> "This frame has scenes of its own that FrameOS Cloud does not hold, and this would remove them. Open the frame on the web to import or replace them."
            "unsupported_type" -> "Only JPEG, PNG, GIF and WebP photos can be uploaded."
            "storage_quota_exceeded" -> "Your storage is full."
            "exists" -> "Something with that name is already there."
            "not_found" -> "It is not there any more."
            "photos_unavailable" -> "Photos are not available on this account right now."
            "ai_disabled" -> "AI is turned off for this account."
            "daily_cap_reached" -> "You have used today's AI allowance."
            "monthly_cap_reached" -> "You have used this month's AI allowance."
            "missing_api_key" -> "Add an OpenAI key in Settings to use AI."
            "turn_in_progress" -> "The AI is still answering the last message."
            "invalid_frame" -> "That frame is not on this account."
            "invalid_password" -> "That password is not right."
            "second_factor_required" -> "Type the code from your authenticator instead of the password."
            "settings_not_supported_by_device" -> "This frame does not take these settings."
            "settings_too_large_for_device" ->
                "These settings are more than this board can take in one go. Shorten the button actions, or save them in smaller steps."
            "invalid_settings" -> "The frame did not take these values. Check them and try again."
            "scene_name_taken" -> "You already have a scene with that name."
            "too_many_turns" -> "The AI is busy with other messages. Try again in a moment."
            "no_preview" -> "The frame shows no preview."
            "chunk_too_large", "too_large" -> "That file is too large."
            // Linking a frame and making a virtual one (the web's LinkRunningFrameForm, VirtualFrameForm).
            "invalid_user_code" -> "No frame is waiting with that code. Check the code on the frame: it is 8 letters and digits."
            "device_request_approved" -> "That code was already approved."
            "device_request_denied" -> "That request was cancelled. Ask the frame for a new code."
            "device_request_expired", "expired_token" -> "That code ran out. Ask the frame for a new one."
            "device_request_conflict" -> "That request changed meanwhile. Type the code again."
            "encryption_not_configured" -> "FrameOS Cloud cannot link frames right now. Try again later."
            "invalid_size" -> "Width and height are whole numbers from 16 to 4096."
            "size_too_large" -> "That is more pixels than one frame can have. Make it smaller."
            "invalid_name" -> "That name will not work. Try a shorter one."
            else -> ""
        }
    }
}
