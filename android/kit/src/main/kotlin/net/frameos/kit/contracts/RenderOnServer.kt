package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.strictString

/** Where a frame's scenes run. */
enum class RenderMode(val wire: String) { LOCAL("local"), REMOTE("remote") }

/**
 * Where an ESP32's scenes run (docs/server-rendering.md): on the frame's own
 * runtime, or on its control plane, which hands it the finished picture. A
 * port of frontend/src/utils/renderOnServer.ts and of the backend Power
 * section's board rule (embeddedPowerProfileFor, isThinClientEmbeddedPlatform);
 * both replay docs/render-on-server-fixtures.json.
 */
object RenderOnServer {
    // What the backend reads as remote (embedded_render_mode_for_frame): `remote` and three old aliases.
    private val remoteSpellings = setOf("remote", "thin_client", "thinclient", "backend")
    private val localSpellings = setOf("local", "on_device", "ondevice")

    // Boards without a runtime of their own: the plane renders every picture for them.
    private val thinPlatformPrefixes = listOf("esp32-c3", "pico", "virtual")

    // The backend's thin-client platforms (devices.ts isThinClientEmbeddedPlatform), matched exactly.
    private val backendThinPlatforms = setOf("esp32-c3", "esp32", "pico-w", "pico-2w")

    /** A stored render mode in any of its spellings, or null when unset or unknown. */
    fun normalize(value: JsonValue?): RenderMode? = when (value.strictString?.trim()?.lowercase()?.replace('-', '_')) {
        in remoteSpellings -> RenderMode.REMOTE
        in localSpellings -> RenderMode.LOCAL
        else -> null
    }

    /**
     * Whether the board the frame reported can run its own scenes: an ESP32-S3
     * can, a C3, a classic ESP32, a Pico and a virtual frame cannot. A frame
     * that never reported its hardware is given the benefit of the doubt.
     */
    fun canRenderItself(hardware: JsonValue?): Boolean {
        if (hardware["localRenderSupported"].strictBool == false) return false
        val platform = hardware["platform"].strictString.orEmpty().lowercase()
        return thinPlatformPrefixes.none(platform::startsWith)
    }

    /**
     * The render mode a backend frame is set to: its device_config, then its
     * embedded block, `local` by default.
     */
    fun backendMode(deviceConfig: JsonValue?, embedded: JsonValue?): RenderMode =
        listOf(deviceConfig, embedded).firstNotNullOfOrNull { normalize(it["renderMode"].nonNull ?: it["render_mode"]) }
            ?: RenderMode.LOCAL

    /** The render mode a cloud frame is set to: the owner's setting, else what the device reports. */
    fun cloudMode(renderMode: JsonValue?, hardware: JsonValue?): RenderMode =
        normalize(renderMode) ?: normalize(hardware["renderMode"]) ?: RenderMode.LOCAL

    /** The backend Power section's profile for a board (null: no section, a virtual frame). */
    fun backendPowerProfile(platform: String?): String? = when {
        platform == "virtual" -> null
        platform.orEmpty().lowercase().startsWith("pico") -> "pico"
        else -> "esp32"
    }

    /**
     * Whether a backend frame's Power section offers "Render scenes": an ESP32
     * that is not a thin client already.
     */
    fun backendOffers(platform: String?): Boolean =
        backendPowerProfile(platform) == "esp32" && platform.orEmpty() !in backendThinPlatforms

    /** A backend board that is a thin client: by its exact name, or a board with no runtime at all. */
    internal fun isThinBackendPlatform(platform: String): Boolean =
        platform in backendThinPlatforms || thinPlatformPrefixes.any(platform::startsWith)
}
