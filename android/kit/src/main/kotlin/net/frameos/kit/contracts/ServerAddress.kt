package net.frameos.kit.contracts

import net.frameos.kit.core.Account
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.string
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** [scheme] is "" and [port] null when the address did not say. */
data class ServerAddressParts(val scheme: String, val host: String, val port: Int?)

/**
 * A typed backend address, split the way every plane splits one
 * (docs/server-address-fixtures.json; the SPA's `splitServerAddress` in
 * frontend/src/utils/backendAddress.ts, the backend's
 * app/utils/server_address.py, the runtime's types.nim). The app reads the
 * address typed on the self-hosted sign-in screen with it, so
 * `frames.local:8989`, `https://frames.example.com` and `[fd00::10]:8989` mean
 * what they mean everywhere else.
 */
object ServerAddress {
    private val typedScheme = Regex("""^([A-Za-z][A-Za-z0-9+.\-]*)://""")

    /**
     * The ONE seed rule for an address that never stated its scheme: https
     * when the port ends in 443, http otherwise.
     */
    fun schemeFromPort(port: Int): String = if (port > 0 && port % 1000 == 443) "https" else "http"

    /**
     * What a stored scheme becomes: a trailing `://` tolerated, anything other
     * than http or https falls back to the seed.
     */
    fun normalizeScheme(scheme: String, port: Int): String =
        scheme.trim().lowercase().removeSuffix("://").takeIf { it == "http" || it == "https" } ?: schemeFromPort(port)

    /**
     * "host", "host:8989", "https://host:8443/x", "[fd00::10]:8989" → parts. A
     * path is dropped; a port that is not a number (`user:pw@host`) and a
     * scheme other than http(s) stay in the host, so a host check refuses the
     * whole thing.
     */
    fun split(value: String): ServerAddressParts {
        var text = value.trim()
        var scheme = ""
        typedScheme.find(text)?.let { match ->
            scheme = match.groupValues[1].lowercase()
            if (scheme != "http" && scheme != "https") return ServerAddressParts("", text, null)
            text = text.substring(match.range.last + 1)
        }
        text = text.substringBefore('/').trim()
        if (text.startsWith("[")) {
            val host = text.substringBefore(']', "") + "]"
            val rest = text.removePrefix(host)
            if (host != "]" && rest.isEmpty()) return ServerAddressParts(scheme, host, null)
            if (host != "]" && rest.startsWith(":")) {
                port(rest.drop(1))?.let { return ServerAddressParts(scheme, host, it) }
            }
            return ServerAddressParts(scheme, text, null)
        }
        if (text.count { it == ':' } == 1) {
            val (host, digits) = text.split(':')
            if (digits.isEmpty()) return ServerAddressParts(scheme, host, null)
            port(digits)?.let { return ServerAddressParts(scheme, host, it) }
        }
        return ServerAddressParts(scheme, text, null)
    }

    private fun port(digits: String): Int? = if (digits.all { it in '0'..'9' }) digits.toIntOrNull() else null

    /**
     * The base URL of a self-hosted backend typed by its owner. A bare host is
     * the backend's default port (8989) over http, as the add-frame form reads
     * it; a port ending in 443 is https unless the address said.
     */
    fun backendBaseUrl(typed: String): HttpUrl? {
        val parts = split(typed)
        if (parts.host.isEmpty() || "@" in parts.host || "://" in parts.host) return null
        val scheme = parts.scheme.ifEmpty { parts.port?.let(::schemeFromPort) ?: "http" }
        val port = parts.port ?: if (parts.scheme.isEmpty()) 8989 else null
        return "$scheme://${parts.host}${port?.let { ":$it" }.orEmpty()}".toHttpUrlOrNull()
    }

    /**
     * The address a new frame is told its backend at (the SPA's
     * `defaultNewFrameServerHost`): Settings' default (`defaults.backendHost`,
     * `backendPort`) when there is one, else the address this app reached the
     * backend at. https is said, http left out; a default that names no scheme
     * takes the app's own only for the same port. Replayed from
     * docs/add-frame-fixtures.json (`serverHost`).
     */
    fun newFrameServerHost(reached: HttpUrl, defaults: JsonValue?): String {
        val own = split(Account.origin(reached))
        val ownPort = reached.port.toString()
        val configured = split(defaults["backendHost"].string.orEmpty())
        val host = configured.host.ifEmpty { own.host }
        val port = defaults["backendPort"].string.orEmpty().trim().ifEmpty { configured.port?.toString() ?: ownPort }
        val scheme = configured.scheme.ifEmpty { if (configured.host.isEmpty() || port == ownPort) own.scheme else "" }
        return (if (scheme == "https") "https://" else "") + "$host:$port"
    }
}
