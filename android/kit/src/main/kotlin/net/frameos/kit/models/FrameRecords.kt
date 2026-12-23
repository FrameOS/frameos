package net.frameos.kit.models

import net.frameos.kit.contracts.BatteryMetric
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.obj
import net.frameos.kit.core.string

/** What a queued or pushed action answered (both planes' shapes). */
data class ActionOutcome(val kind: Kind, val message: String) {
    enum class Kind { DONE, QUEUED, FAILED }

    companion object {
        fun done(message: String) = ActionOutcome(Kind.DONE, message)
        fun queued(message: String) = ActionOutcome(Kind.QUEUED, message)

        /**
         * The cloud's `{command_id, status: "queued"}`, a backend's `"OK"` /
         * `"Success"`, or an ESP32 command outcome `{status, applied, error}`.
         */
        fun from(
            answer: JsonValue, queuedMessage: String = "Sent. The frame applies it when it next checks in.",
        ): ActionOutcome = when (answer["status"].string) {
            "queued" -> queued(queuedMessage)
            "failed" -> ActionOutcome(Kind.FAILED, answer["error"].string ?: "The frame refused it.")
            null -> if (answer["command_id"] != null) queued(queuedMessage) else done(answer["message"].string ?: "Done.")
            else -> done(answer["message"].string ?: "Done.")
        }
    }
}

/** A row of "Waiting for the frame" (`GET …/commands`, same shape on both planes). */
data class PendingCommand(val raw: Map<String, JsonValue>) {
    val id: String get() = raw["id"].string.orEmpty()
    val type: String get() = raw["type"].string.orEmpty()
    val status: String get() = raw["status"].string.orEmpty()
    val createdAt: String? get() = raw["created_at"].string
    val expiresAt: String? get() = raw["expires_at"].string
    val label: String get() = labels[type] ?: type.replace('_', ' ')

    companion object {
        /**
         * The SPA's words for a queued verb (`commandLabels` in
         * frontend/src/scenes/workspace/framePendingCommandsLogic.ts;
         * PendingCommandTest reads that file and compares).
         */
        val labels = mapOf(
            "asset_get" to "Fetch a file for a preview",
            "get_metrics" to "Collect metrics",
            "image_get" to "Fetch the current image",
            "lan_access_challenge" to "Show local network access code",
            "lan_access_set" to "Change local network access",
            "notify_update_available" to "Check for a firmware update",
            "reboot" to "Reboot",
            "refresh_service_settings" to "Re-read service API keys",
            "render" to "Render now",
            "restart_runtime" to "Restart FrameOS",
            "scenes_get" to "Read the frame's own scenes",
            "set_current_scene" to "Switch scene",
            "set_schedule" to "Update the schedule",
            "set_scenes" to "Push scenes",
            "set_settings" to "Deploy settings",
        )
    }
}

/** One log row (`GET …/logs`, `new_log` on both sockets). */
data class LogLine(val raw: Map<String, JsonValue>) {
    val id: Int get() = raw["id"].int ?: 0
    val frameId: String get() = raw["frame_id"].string.orEmpty()
    val timestamp: String get() = raw["timestamp"].string.orEmpty()
    val type: String get() = raw["type"].string.orEmpty()
    val line: String get() = raw["line"].string.orEmpty()

    /** The device's structured line (`{"event": "render:done", ...}`), when it is one. */
    val payload: JsonValue? by lazy { if (line.startsWith("{")) JsonValue.parseOrNull(line) else null }
    val event: String? get() = payload["event"].string
    val isError: Boolean
        get() {
            val event = event.orEmpty()
            return type == "stderr" || "error" in event || event.endsWith(":failed") || payload["error"] != null
        }
}

/** One metrics sample. */
data class MetricSample(val raw: Map<String, JsonValue>) {
    val id: String get() = raw["id"].string ?: timestamp
    val timestamp: String get() = raw["timestamp"].string.orEmpty()
    val metrics: Map<String, JsonValue> get() = raw["metrics"].obj.orEmpty()

    /** What the battery model reads of it. */
    val batteryMetric: BatteryMetric get() = BatteryMetric(timestamp, metrics)
}
