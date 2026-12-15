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
 * browser's sign-in tab opens [url], the cloud comes back to
 * `frameos://sign-in` with a code, and [AuthService.cloudFinishWebSignIn]
 * trades it, with this request's PKCE verifier, for the app's own session. The
 * cloud side is cloud/docs/auth.md "Signing in to the app".
 */
class CloudWebSignIn(
    val baseUrl: HttpUrl,
    val provider: Provider? = null,
    /** Confirming it is you (sudo mode): the cloud asks for a fresh proof. */
    val reauth: Boolean = false,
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
            }.build()

    /**
     * The code the tab came back with, or why there is none. A "Cancel" on the
     * cloud's page reads `cancelled`, which the screens let pass quietly like
     * closing the tab.
     */
    fun code(callback: String): String {
        // The callback is no http URL: its query is read through one that is.
        val scheme = callback.substringBefore("://", "").lowercase()
        val answer = "https://${callback.substringAfter("://", "")}".toHttpUrlOrNull()
        if (scheme != CALLBACK_SCHEME || answer == null || answer.queryParameter("state") != state) {
            throw ApiError(0, "The sign-in came back for another request. Try again.", "invalid_state")
        }
        answer.queryParameter("error")?.let { error ->
            if (error == "access_denied") throw ApiError(0, "Cancelled.", "cancelled")
            throw ApiError(0, "The sign-in did not finish. Try again.", error)
        }
        return answer.queryParameter("code")?.ifEmpty { null }
            ?: throw ApiError(0, "The sign-in did not finish. Try again.", "invalid_grant")
    }

    companion object {
        const val CALLBACK_SCHEME = "frameos"

        private val base64Url = Base64.getUrlEncoder().withoutPadding()

        /** PKCE S256: base64url of the verifier's SHA-256 (RFC 7636). */
        fun challenge(verifier: String): String =
            base64Url.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))

        fun randomToken(bytes: Int = 32): String =
            base64Url.encodeToString(ByteArray(bytes).also(SecureRandom()::nextBytes))
    }
}
