package net.frameos.kit.core

import okhttp3.HttpUrl

/**
 * Which hosts plain http stays private on: the device itself, the local
 * network, a name only the local network resolves. The rule the frames use
 * for an `http://` provider (`fos_url_host_is_local`,
 * embedded/esp32/main/fos_url_guard.c; the backend's `_is_local_host`), with
 * the home-network names the backend's setup check knows
 * (`setup_host_allowed`, app/api/cloud.py). It decides a warning on the
 * sign-in screen, never whether the app connects: how a typed address is read
 * stays [net.frameos.kit.contracts.ServerAddress]'s.
 */
object LocalNetwork {
    private val localSuffixes = listOf(
        ".local", ".localhost", ".lan", ".home", ".internal", ".localdomain", ".home.arpa", ".fritz.box",
    )

    /**
     * Loopback, a private or link-local address (RFC 1918, 169.254/16, the
     * carrier-grade 100.64/10, fc00::/7, fe80::/10), `localhost`, a name
     * without a dot, or one under a home-network suffix.
     */
    fun isLocalHost(rawHost: String): Boolean {
        val host = rawHost.trim().lowercase().removeSurrounding("[", "]").removeSuffix(".")
        if (host.isEmpty()) return false
        if (host.contains(':')) {
            // An IPv6 literal, its zone (`%wlan0`) aside.
            val address = host.substringBefore('%')
            return address == "::1" || listOf("fc", "fd", "fe8", "fe9", "fea", "feb").any(address::startsWith)
        }
        ipv4Octets(host)?.let { (a, b) ->
            return a == 127 || a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) ||
                (a == 169 && b == 254) || (a == 100 && b in 64..127)
        }
        if (!host.contains('.')) return true
        return localSuffixes.any(host::endsWith)
    }

    /** `a.b.c.d` with four decimal numbers up to 255, or null. */
    private fun ipv4Octets(host: String): List<Int>? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        return parts.map { part ->
            if (part.length !in 1..3 || !part.all { it in '0'..'9' }) return null
            part.toInt().also { if (it > 255) return null }
        }
    }

    /**
     * Whether what the app sends to [url] (the password at sign-in, its API
     * token on every request after) crosses a network that is not the local
     * one unencrypted: plain http to a host that is not local.
     */
    fun sendsInClearBeyondIt(url: HttpUrl): Boolean = url.scheme == "http" && !isLocalHost(url.host)
}
