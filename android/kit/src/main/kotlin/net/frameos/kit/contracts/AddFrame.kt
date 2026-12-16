package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

// Adding a frame: what the web's forms decide before they ask the plane, held
// to them by docs/add-frame-fixtures.json (AddFrameTest). The requests are
// services/AddFrame.kt; the iOS kit's twin is Contracts/AddFrame.swift.

/**
 * What the web's Adopt frame pane sends a self-hosted backend (the SPA's
 * frontend/src/scenes/frames/adoptFrame.ts). Two ways in: the six-digit code
 * the frame shows on its own screen (Settings, the gear, Link to backend), or a
 * Pi's admin login.
 */
data class AdoptFrame(
    val method: Method = Method.CODE,
    /** The frame's address, as the backend reaches it. */
    val host: String = "",
    /** Left empty, the backend tries 8787 (a Pi) and, with a code, 80 (an ESP32). */
    val port: String = "",
    val code: String = "",
    val adminUser: String = "",
    val adminPassword: String = "",
    /** The backend's address, as the frame reaches it. */
    val serverHost: String = "",
    val name: String = "",
) {
    enum class Method(val wire: String) { CODE("code"), LOGIN("login") }

    data class Pasted(val host: String, val port: String, val code: String)

    /** The address field as it is typed: pasted from the frame's QR code, it fills the port and the code too. */
    fun typeHost(typed: String): AdoptFrame {
        val pasted = paste(typed) ?: return copy(host = typed)
        return copy(method = Method.CODE, host = pasted.host, port = pasted.port, code = pasted.code)
    }

    val canSubmit: Boolean
        get() = host.isNotBlank() && serverHost.isNotBlank() && when (method) {
            Method.CODE -> code.length == CODE_DIGITS
            Method.LOGIN -> adminUser.isNotBlank() && adminPassword.isNotEmpty()
        }

    /** The body of `POST /api/frames/adopt`. */
    val requestBody: JsonValue
        get() {
            val body = mutableMapOf<String, Any?>("frame_host" to host.trim(), "server_host" to serverHost.trim())
            port.trim().toIntOrNull()?.takeIf { it > 0 }?.let { body["frame_port"] = it }
            when (method) {
                Method.CODE -> body["code"] = code
                Method.LOGIN -> {
                    body["admin_username"] = adminUser.trim()
                    body["admin_password"] = adminPassword
                }
            }
            if (name.isNotBlank()) body["name"] = name.trim()
            return jsonObject(*body.toList().toTypedArray())
        }

    companion object {
        const val CODE_DIGITS = 6

        private val qrText = Regex("""\s*([^\s:/\[\]]+|\[[0-9A-Fa-f:]+\])(?::([0-9]{1,5}))?\s+([0-9]{3}[\s-]?[0-9]{3})\s*""")
        private val loopback =
            Regex("""(https?://)?(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)(:[0-9]+)?/?""", RegexOption.IGNORE_CASE)

        /** What the code field keeps of what was typed or pasted: digits, six at most. */
        fun codeInput(typed: String): String = typed.filter { it in '0'..'9' }.take(CODE_DIGITS)

        /**
         * What the frame page's QR code says (docs/scene-settings.md
         * "Connecting the frame"): "10.0.0.42:8787 123456", the port left out
         * when it is 80. null for anything else, which is an address as typed.
         */
        fun paste(typed: String): Pasted? {
            val (host, port, code) = qrText.matchEntire(typed)?.destructured ?: return null
            return Pasted(host, port, codeInput(code))
        }

        /** A backend address no frame can reach: the very machine, as it names itself. */
        fun isLoopback(serverHost: String): Boolean = loopback.matches(serverHost.trim())
    }
}

/**
 * The code a frame shows for FrameOS Cloud (Settings, the gear, Link to
 * cloud): eight letters and digits, the dash in the middle optional.
 */
object LinkCode {
    const val LENGTH = 8

    /**
     * What the code field keeps of what was typed or pasted. The link the
     * frame's QR code holds (`…/device?user_code=H7LU-JLWN`) is its code.
     */
    fun input(typed: String): String {
        val text = if ("user_code=" in typed) typed.substringAfter("user_code=").substringBefore('&').substringBefore('#') else typed
        var letters = 0
        return buildString {
            for (character in text.uppercase()) {
                if (letters == LENGTH) break
                if (character in 'A'..'Z' || character in '0'..'9') letters += 1 else if (character != '-') continue
                append(character)
            }
        }
    }

    fun isWhole(code: String): Boolean = code.count { it != '-' } == LENGTH
}

/**
 * Which frame of the list is the one just linked (the cloud's
 * `findEnrolledFrame`, cloud-frontend/src/components/enrollmentWatch.ts): the
 * newest that was not there before, one that waits for its owner first.
 */
object EnrolledFrame {
    /** How often the list is asked while a linked frame is on its way, and after how long there is something to say about it (the web's numbers). */
    const val POLL_SECONDS = 5
    const val HINT_SECONDS = 120

    fun find(frames: List<Frame>, known: Set<String>): Frame? {
        val fresh = frames.filter { it.id.isNotEmpty() && it.id !in known }.sortedByDescending { it["created_at"].string.orEmpty() }
        return fresh.firstOrNull { it.status == "pending" } ?: fresh.firstOrNull()
    }
}

/**
 * What a virtual frame is offered (the cloud's VirtualFrameForm.tsx, the
 * backend's `virtualColorModes` in frontend/src/devices.ts).
 */
object VirtualFrame {
    data class Size(val label: String, val width: Int, val height: Int)

    data class ColorMode(val value: String, val label: String)

    val sizes = listOf(
        Size("800 × 480", 800, 480),
        Size("1280 × 720 (HD)", 1280, 720),
        Size("1920 × 1080 (Full HD)", 1920, 1080),
        Size("1080 × 1920 (Full HD, portrait)", 1080, 1920),
        Size("1024 × 768 (tablet)", 1024, 768),
    )

    /** The smallest and largest side either plane takes. */
    val sides = 16..4096

    val colorModes = listOf(
        ColorMode("rgb", "Full color"),
        ColorMode("bw", "Black & white"),
        ColorMode("gray4", "4-level grayscale"),
        ColorMode("bwyr", "Black/White/Yellow/Red"),
        ColorMode("sevencolor", "7-color ACeP"),
        ColorMode("spectra6", "Spectra 6"),
    )
}
