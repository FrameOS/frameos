package net.frameos.kit.services

import net.frameos.kit.core.Account
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string
import okhttp3.HttpUrl

/** An account signed in, with the client that holds its credentials (saved already). */
class SignedIn(val account: Account, val client: ApiClient)

sealed interface CloudStep {
    class Done(val signedIn: SignedIn) : CloudStep

    /**
     * The account has a second factor: ask for the code, then
     * [AuthService.cloudSecondFactor]. The client holds the short-lived
     * `frameos_signin_pending` cookie the code is checked against.
     */
    class SecondFactor internal constructor(internal val client: ApiClient) : CloudStep
}

/**
 * Signing in and out of either plane, with the routes the web sign-in pages
 * use (cloud: app/api/auth/..., cloud/docs/auth.md; backend: app/api/auth.py).
 */
class AuthService(private val host: KitHost) {
    /**
     * The clients a sign-in runs on keep nothing: one that fails halfway, or
     * turns out to be another account's, must not touch what is stored.
     */
    private val signingIn = host.unsaved()

    /** `POST /api/auth/login {email, password}`. */
    suspend fun cloudSignIn(baseUrl: HttpUrl, email: String, password: String): CloudStep {
        val client = ApiClient(Account(PlaneKind.CLOUD, baseUrl, email.trim()), AccountCredentials(), signingIn)
        val answer = client.post("/api/auth/login", jsonObject("email" to client.account.email, "password" to password))
        if (answer["second_factor_required"].bool == true) return CloudStep.SecondFactor(client)
        return CloudStep.Done(finishCloud(client))
    }

    /** `POST /api/auth/second-factor/code {code}` (a TOTP or a recovery code). */
    suspend fun cloudSecondFactor(pending: CloudStep.SecondFactor, code: String): SignedIn {
        pending.client.post("/api/auth/second-factor/code", jsonObject("code" to code.trim()))
        return finishCloud(pending.client)
    }

    /** Who am I: the light probe, and proof the cookie took. */
    private suspend fun finishCloud(client: ApiClient, account: Account = client.account): SignedIn {
        val email = client.get("/api/account/security")["email"].string
        return kept(account.copy(email = email?.ifEmpty { null } ?: account.email), client)
    }

    /** The account as it turned out, its credentials saved: the client a sign-in began with knew less of it. */
    private fun kept(account: Account, from: ApiClient): SignedIn {
        val client = ApiClient(account, from.currentCredentials, host)
        client.adoptCookies(from.cookies())
        client.currentCredentials.save(host.secrets, account.id)
        return SignedIn(account, client)
    }

    /**
     * `POST /api/auth/app/token {code, code_verifier}`: the cloud sets the
     * app's own session cookie ([CloudWebSignIn]). Confirming it is you
     * ([expecting]), the session must be the same account's; it is kept under
     * that account.
     */
    suspend fun cloudFinishWebSignIn(request: CloudWebSignIn, callback: String, expecting: Account? = null): SignedIn {
        val code = request.code(callback)
        val draft = expecting ?: Account(PlaneKind.CLOUD, request.baseUrl, email = "")
        val client = ApiClient(draft, AccountCredentials(), signingIn)
        val answer = client.post("/api/auth/app/token", jsonObject("code" to code, "code_verifier" to request.verifier))
        val email = answer["email"].string.orEmpty()
        if (expecting != null && !email.equals(expecting.email, ignoreCase = true)) {
            endCloudSession(client)
            throw ApiError(
                0, "That browser is signed in as $email. Sign in there as ${expecting.email}, then try again.", "other_account",
            )
        }
        return finishCloud(client, if (email.isEmpty()) draft else draft.copy(email = email))
    }

    /** The backend's first-run question: is there an account to sign in to yet? */
    suspend fun backendHasFirstUser(baseUrl: HttpUrl): Boolean {
        val probe = ApiClient(Account(PlaneKind.BACKEND, baseUrl, email = ""), AccountCredentials(), signingIn)
        return probe.get("/api/has_first_user", timeoutSeconds = 20)["has_first_user"].bool ?: true
    }

    /**
     * `POST /api/login` (an OAuth2 password form), then the project, then a
     * long-lived API token so the phone stays signed in past the JWT's seven
     * days. The `frameos_session` cookie from the login is kept for `/ws`.
     * [signUp] makes the first account of an empty backend.
     */
    suspend fun backendSignIn(baseUrl: HttpUrl, email: String, password: String, signUp: Boolean = false): SignedIn {
        val draft = Account(PlaneKind.BACKEND, baseUrl, email.trim())
        val login = ApiClient(draft, AccountCredentials(), signingIn)
        val answer = if (signUp) {
            login.post(
                "/api/signup",
                jsonObject("email" to draft.email, "password" to password, "password2" to password, "newsletter" to false),
            )
        } else {
            val form = mapOf("username" to draft.email, "password" to password, "grant_type" to "password")
            login.call("POST", "/api/login", body = ApiClient.Body.Form(form))
        }
        val jwt = answer["access_token"].string?.ifEmpty { null }
            ?: throw ApiError(0, "The backend did not hand out a sign-in token.")
        login.updateCredentials { it.copy(bearer = jwt) }
        val projectId = login.get("/api/projects")["projects"][0]["id"].int
            ?: throw ApiError(0, "This backend has no project to open.")

        // A year-long token, so a week without the app does not sign it out. A
        // backend that refuses (an older one, a policy) keeps the JWT.
        val token = orNull {
            login.post(
                "/api/user/api_tokens",
                jsonObject("name" to TOKEN_NAME, "access" to "full", "expires_in_days" to 365, "current_password" to password),
            )
        }
        token["token"].string?.takeIf { it.startsWith("fb_api") }?.let { secret ->
            login.updateCredentials { it.copy(bearer = secret, apiTokenId = token["api_token"]["id"].string) }
        }
        val named = orNull { login.get("/api/user") }["email"].string?.ifEmpty { null }
        return kept(draft.copy(projectId = projectId, email = named ?: draft.email), login)
    }

    /** Ends the session on the plane (best effort) and forgets the credentials. */
    suspend fun signOut(client: ApiClient) {
        if (client.kind == PlaneKind.CLOUD) {
            endCloudSession(client)
        } else {
            // The login session first (the socket's cookie), while the token
            // still opens the route; then the token itself.
            orNull { client.post("/api/logout") }
            client.currentCredentials.apiTokenId?.let { id ->
                orNull { client.call("DELETE", "/api/user/api_tokens/${ApiPaths.segment(id)}") }
            }
        }
        client.forgetCredentials()
    }

    /**
     * Signs one cloud session out on the cloud, leaving what is stored alone
     * (a session replaced by a fresher one).
     */
    suspend fun endCloudSession(client: ApiClient) {
        client.onUnauthorized = null
        orNull { client.post("/api/auth/logout") }
    }

    /** The cloud's sudo mode (`403 reauth_required`): prove it is you again, by the code or the password. */
    suspend fun cloudReauth(client: ApiClient, password: String? = null, code: String? = null) {
        val body = if (!code.isNullOrEmpty()) jsonObject("code" to code) else jsonObject("password" to password.orEmpty())
        client.post("/api/auth/reauth", body)
    }

    private companion object {
        /** What the backend's API tokens page lists it as. */
        const val TOKEN_NAME = "FrameOS Android app"
    }
}
