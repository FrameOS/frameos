package net.frameos.kit.services

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

/**
 * What the voice chat may do on a frame (docs/voice-chat.md): the owner's four
 * switches, plane-side policy, every one on by default. The cloud keeps them
 * in `voice_permissions`, a backend in device_config. A copy of
 * frontend/src/utils/voiceChat.ts; keys and defaults agree with
 * cloud/apps/auth-web/src/lib/voice-permissions.ts and
 * backend/app/utils/voice_chat.py.
 */
data class VoicePermissions(private val off: Set<Permission> = emptySet()) {
    enum class Permission(val wire: String, internal val camel: String, internal val snake: String, val title: String) {
        CHANGE_SETTINGS("change_settings", "voiceChangeSettings", "voice_change_settings", "Change settings"),
        USE_SCENES("use_scenes", "voiceUseScenes", "voice_use_scenes", "Use installed scenes"),
        CREATE_SCENES("create_scenes", "voiceCreateScenes", "voice_create_scenes", "Create new scenes"),
        USE_ALBUMS("use_albums", "voiceUseAlbums", "voice_use_albums", "Access photo albums"),
    }

    fun allows(permission: Permission): Boolean = permission !in off

    fun with(permission: Permission, allowed: Boolean) = VoicePermissions(if (allowed) off - permission else off + permission)

    companion object {
        fun of(frame: Frame, plane: PlaneKind): VoicePermissions = VoicePermissions(
            Permission.entries.filter { permission ->
                val value = when (plane) {
                    PlaneKind.CLOUD -> frame["voice_permissions"][permission.wire]
                    PlaneKind.BACKEND -> frame.deviceConfig[permission.camel].nonNull ?: frame.deviceConfig[permission.snake]
                }
                value.strictBool == false
            }.toSet(),
        )
    }
}

suspend fun FrameOsService.saveVoicePermissions(frame: Frame, permissions: VoicePermissions) {
    val all = VoicePermissions.Permission.entries
    if (kind == PlaneKind.CLOUD) {
        client.post(framePath(frame, "/voice/permissions"), jsonObject(all.associate { it.wire to JsonValue.Bool(permissions.allows(it)) }))
        return
    }
    val config = frame.deviceConfig - all.map { it.snake }.toSet() + all.map { it.camel to JsonValue.Bool(permissions.allows(it)) }
    // Plane-side policy: saved on the backend, never deployed.
    client.post(framePath(frame), jsonObject("device_config" to config))
}

/**
 * Whether a frame has a microphone at all (frontend/src/utils/voiceChat.ts):
 * the voice controls are drawn only then. Both tables are pinned to the
 * backend's presets by backend/app/tasks/tests/test_microphone_presets.py,
 * which reads them out of this file.
 */
object Microphone {
    private class Pins(val clk: Int, val data: Int)

    private val presetPins = mapOf(
        "seeed_reterminal_sticky" to Pins(clk = 19, data = 20),
        "seeed_reterminal_e1001" to Pins(clk = 42, data = 41),
        "seeed_reterminal_e1002" to Pins(clk = 42, data = 41),
        "seeed_reterminal_e1003" to Pins(clk = 42, data = 41),
        "elecrow_crowpanel_watch_2in01" to Pins(clk = 12, data = 11),
        "elecrow_crowpanel_advance_2in8" to Pins(clk = 9, data = 10),
    )
    private val codecPresets = setOf(
        "waveshare_esp32_s3_photopainter",
        "waveshare_esp32_s3_epaper_13_3e6",
        "waveshare_esp32_s3_rlcd_4_2",
        "waveshare_esp32_s3_touch_amoled_1_75",
        "waveshare_esp32_s3_touch_amoled_2_06",
        "espressif_esp_mosaico",
    )

    fun present(frame: Frame, plane: PlaneKind): Boolean {
        val config = frame.deviceConfig
        val hardware = frame.hardware
        val cloud = plane == PlaneKind.CLOUD
        if (!cloud && frame.mode != "embedded") return false
        val preset = if (cloud) {
            hardware["hardwarePreset"].string
        } else {
            frame["embedded"]["hardwarePreset"].string ?: config["hardwarePreset"].string
        }
        if (preset in codecPresets) return true

        /** A pin of the owner's own, else the board's; -1 is none. */
        fun pin(camel: String, snake: String, board: Int?): Int {
            val own = if (cloud) frame[snake].int ?: hardware[camel].int else (config[camel].nonNull ?: config[snake].nonNull).int
            return own ?: board ?: -1
        }
        val board = presetPins[preset]
        return pin("micClkPin", "mic_clk_pin", board?.clk) >= 0 && pin("micDataPin", "mic_data_pin", board?.data) >= 0
    }
}
