package net.frameos.kit.services

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import net.frameos.kit.core.ApiError
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Signing in to FrameOS Cloud through its web sign-in (Google, Apple, a
 * passkey, two-factor), for what a password form in the app cannot do: the
 * browser's sign-in tab opens [url], the cloud comes back with a code, and
 * [AuthService.cloudFinishWebSignIn] trades it, with this request's PKCE
 * verifier, for the app's own session. The cloud side is cloud/docs/auth.md
 * "Signing in to the app".
 *
 * The way back is the cloud's own App Link, [LINK_PATH] on its address
 * ([link]): Android hands that only to the app the cloud names. Any app can
 * claim `frameos://sign-in`, the other way back, which only a development
 * build takes.
 */
class CloudWebSignIn(
    val baseUrl: HttpUrl,
    val provider: Provider? = null,
    /** Confirming it is you (sudo mode): the cloud asks for a fresh proof. */
    val reauth: Boolean = false,
    /** Back through the cloud's App Link rather than `frameos://`. */
    val link: Boolean = true,
    val verifier: String = randomToken(),
    val state: String = randomToken(bytes = 16),
) {
    enum class Provider(val wire: String) { GOOGLE("google"), APPLE("apple") }

    /** What the sign-in tab opens. */
    val url: HttpUrl
        get() = baseUrl.newBuilder().encodedPath("/api/auth/app/authorize").query(null)
            .addQueryParameter("code_challenge", challenge(verifier))
            .addQueryParameter("code_challenge_method", "S256")
            .addQueryParameter("state", state)
            .apply {
                provider?.let { addQueryParameter("provider", it.wire) }
                if (reauth) addQueryParameter("reauth", "1")
                if (link) addQueryParameter("return", "link")
            }.build()

    /** Where the cloud sends the code back: its App Link, or the scheme. */
    val callback: String
        get() = if (link) baseUrl.resolve(LINK_PATH).toString() else "$CALLBACK_SCHEME://sign-in"

    /**
     * The code the tab came back with, or why there is none. A "Cancel" on the
     * cloud's page reads `cancelled`, which the screens let pass quietly like
     * closing the tab.
     */
    fun code(callback: String): String {
        val answer = cameBack(callback)
        if (answer == null || answer.queryParameter("state") != state) {
            throw ApiError(0, "The sign-in came back for another request. Try again.", "invalid_state")
        }
        answer.queryParameter("error")?.let { error ->
            if (error == "access_denied") throw ApiError(0, "Cancelled.", "cancelled")
            throw ApiError(0, "The sign-in did not finish. Try again.", error)
        }
        return answer.queryParameter("code")?.ifEmpty { null }
            ?: throw ApiError(0, "The sign-in did not finish. Try again.", "invalid_grant")
    }

    /** Whether [callback] answers this request (its way back and its state), whatever it says. */
    fun answers(callback: String): Boolean = cameBack(callback)?.queryParameter("state") == state

    /** The callback as an http URL, when it is the way back this request asked for. */
    private fun cameBack(callback: String): HttpUrl? {
        if (link) {
            val url = callback.toHttpUrlOrNull() ?: return null
            val expected = baseUrl.resolve(LINK_PATH) ?: return null
            val same = url.scheme == expected.scheme && url.host == expected.host && url.port == expected.port &&
                url.encodedPath == expected.encodedPath
            return if (same) url else null
        }
        // frameos://sign-in?…, no http URL: its query is read through one that is.
        if (callback.substringBefore("://", "").lowercase() != CALLBACK_SCHEME) return null
        return "https://${callback.substringAfter("://")}".toHttpUrlOrNull()?.takeIf { it.host == "sign-in" }
    }

    companion object {
        const val CALLBACK_SCHEME = "frameos"

        /** The cloud's App Link back (`appSignInLinkPath` in its src/lib/app-sign-in.ts). */
        const val LINK_PATH = "/api/auth/app/signed-in"

        private val base64Url = Base64.getUrlEncoder().withoutPadding()

        /** PKCE S256: base64url of the verifier's SHA-256 (RFC 7636). */
        fun challenge(verifier: String): String =
            base64Url.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))

        fun randomToken(bytes: Int = 32): String =
            base64Url.encodeToString(ByteArray(bytes).also(SecureRandom()::nextBytes))
    }
}
