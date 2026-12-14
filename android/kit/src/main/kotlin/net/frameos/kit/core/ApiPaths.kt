package net.frameos.kit.core

/** Path rules shared by both planes. */
object ApiPaths {
    private val unscoped = setOf(
        "/api/login", "/api/logout", "/api/signup", "/api/has_first_user", "/api/user",
        "/api/cloud", "/api/generate_ssh_keys", "/api/log",
    )
    private val scopedPrefixes = listOf(
        "/api/ai", "/api/apps", "/api/assets", "/api/fonts", "/api/frame-bootstrap", "/api/frames",
        "/api/photos", "/api/repositories", "/api/settings", "/api/templates",
    )

    /**
     * The SPA's `isProjectScopedApiPath` (frontend/src/utils/projectApi.ts),
     * pinned to it by docs/api-path-fixtures.json.
     */
    fun isProjectScoped(path: String): Boolean {
        if (!path.startsWith("/api/") || path.startsWith("/api/projects/")) return false
        if (path in unscoped || listOf("/api/user/", "/api/system/", "/api/cloud/").any(path::startsWith)) return false
        return scopedPrefixes.any { path == it || path.startsWith("$it/") || path.startsWith("$it?") }
    }

    // What RFC 3986 lets stand in a path segment ("pchar"), and the slash.
    private const val UNRESERVED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    private const val SEGMENT = "$UNRESERVED!$&'()*+,=:@"
    private const val PATH = "$SEGMENT/"

    // A query value: `&`, `=` and `+` (a space to most servers) are encoded, the rest of pchar is not.
    private const val QUERY = "$UNRESERVED!$'()*,:@/?;"

    /**
     * Percent-encodes each segment of a path, keeping its slashes (scene ids
     * like `system/index` are a path on both planes' scene-image routes).
     */
    fun encodePath(path: String): String = encode(path, PATH)

    /** One path segment, slashes encoded too. */
    fun segment(value: String): String = encode(value, SEGMENT)

    /**
     * The last step before the wire: what a caller left raw is encoded, what
     * it already encoded ([segment], [encodePath]) is kept as it is.
     */
    internal fun encodeWirePath(path: String): String = encode(path, "$PATH%")

    internal fun encodeQuery(value: String): String = encode(value, QUERY)

    internal fun formEncode(fields: Map<String, String>): String =
        fields.entries.joinToString("&") { (key, value) -> "${encode(key, UNRESERVED)}=${encode(value, UNRESERVED)}" }

    /**
     * Whether a wire path has a `.` or `..` segment, encoded or not. The HTTP
     * client would resolve it, so an id holding one would name another route.
     */
    internal fun hasDotSegment(wirePath: String): Boolean =
        wirePath.split('/').any { it.replace("%2e", ".", ignoreCase = true).let { part -> part == "." || part == ".." } }

    private fun encode(text: String, allowed: String): String {
        val out = StringBuilder(text.length)
        for (byte in text.toByteArray(Charsets.UTF_8)) {
            val code = byte.toInt() and 0xff
            if (code < 0x80 && code.toChar() in allowed) out.append(code.toChar()) else out.append("%%%02X".format(code))
        }
        return out.toString()
    }
}
