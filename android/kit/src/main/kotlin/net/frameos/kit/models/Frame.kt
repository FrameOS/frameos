package net.frameos.kit.models

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.array
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.obj
import net.frameos.kit.core.string

/**
 * A frame as either control plane serves it (`GET /api/frames`,
 * `GET /api/frames/:id`). The two planes send different subsets of one
 * snake_case shape (the SPA's `FrameType` in frontend/src/types.tsx), so the
 * app keeps the whole object and reads fields by their wire names, the way
 * the SPA does: a field one plane lacks reads as absent, and a settings save
 * sends back what it did not touch exactly as it came.
 */
data class Frame(val raw: Map<String, JsonValue>) {
    operator fun get(key: String): JsonValue? = raw[key]

    /** Backend ids are integers, cloud ids uuids: both travel as text here. */
    val id: String get() = raw["id"].string.orEmpty()
    val name: String get() = raw["name"].string.orEmpty()
    val displayName: String
        get() = name.trim().ifEmpty { frameHost.orEmpty() }.ifEmpty { "Frame $id" }

    val status: String get() = raw["status"].string.orEmpty()
    val connected: Boolean? get() = raw["connected"].bool
    val activeConnections: Int get() = raw["active_connections"].int ?: 0
    val lastLogAt: String? get() = raw["last_log_at"].string
    val lastSeenAt: String? get() = raw["last_seen_at"].string
    val nextWakeAt: String? get() = raw["next_wake_at"].string
    val nextRenderAt: String? get() = raw["next_render_at"].string
    val sleepReason: String? get() = raw["sleep_reason"].string
    val frameosVersion: String? get() = raw["frameos_version"].string
    val managedBy: String? get() = raw["managed_by"].string
    val mode: String? get() = raw["mode"].string
    val device: String? get() = raw["device"].string
    val frameHost: String? get() = raw["frame_host"].string
    val width: Int? get() = raw["width"].int
    val height: Int? get() = raw["height"].int
    val rotate: Int? get() = raw["rotate"].int
    val scenesChecksum: String? get() = raw["scenes_checksum"].string
    val lastSuccessfulDeployAt: String? get() = raw["last_successful_deploy_at"].string
    val archived: Boolean get() = raw["archived"].bool == true
    val pendingCommandTypes: List<String> get() = raw["pending_command_types"].array.orEmpty().mapNotNull { it.string }
    val deviceConfig: Map<String, JsonValue> get() = raw["device_config"].obj.orEmpty()
    val lastMetrics: Map<String, JsonValue> get() = raw["last_metrics"].obj.orEmpty()
    val deployProgress: JsonValue? get() = raw["deploy_progress"]
    val firmwareUpdate: JsonValue? get() = raw["firmware_update"]
    val scenePreview: JsonValue? get() = raw["scene_preview"]

    /**
     * `hardware.platform` as the device reports it (cloud), else the backend's
     * `mode`. Used only to choose what to draw, never trusted.
     */
    val hardware: Map<String, JsonValue> get() = raw["hardware"].obj.orEmpty()

    val isEmbedded: Boolean
        get() = mode == "embedded" || hardware["platform"].string.orEmpty().lowercase().let {
            it.startsWith("esp32") || it.startsWith("pico")
        }

    /**
     * A Raspberry Pi Pico W / Pico 2 W (the Pimoroni Inky Frames): the thin
     * client its control plane draws every picture for. The cloud's
     * `hardware.platform` or a backend's `embedded.platform` says "pico-w" /
     * "pico-2w" (the SPA's isPicoPlatform).
     */
    val isPico: Boolean
        get() = (hardware["platform"].string ?: raw["embedded"]["platform"].string).orEmpty().lowercase().startsWith("pico")

    fun deviceConfigValue(camel: String, snake: String): JsonValue? = deviceConfig[camel] ?: deviceConfig[snake]

    /** Cloud frames carry no last_log_at, only the hub's last_seen_at. */
    val activityTimestamp: String? get() = lastLogAt ?: lastSeenAt

    /** The rotation-corrected aspect ratio of the panel, for image placeholders. */
    val aspectRatio: Double
        get() {
            val width = width ?: 0
            val height = height ?: 0
            if (width <= 0 || height <= 0) return 4.0 / 3.0
            val turned = (rotate ?: 0) % 180 != 0
            return if (turned) height.toDouble() / width else width.toDouble() / height
        }
}
