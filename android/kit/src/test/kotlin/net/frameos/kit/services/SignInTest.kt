package net.frameos.kit.services

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import net.frameos.kit.core.Account
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.MemoryStore
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.StoredCookie
import net.frameos.kit.core.get
import net.frameos.kit.core.string
import okhttp3.HttpUrl.Companion.toHttpUrl

/** Signing in and out of either plane, and the app half of the web sign-in (cloud/docs/auth.md "Signing in to the app"). */
class SignInTest {
    private val server = MockWebServer()
    private val store = MemoryStore()
    private val auth = AuthService(KitHost(store))

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    private val url get() = server.url("/")

    private fun answer(body: String = "{}", code: Int = 200, cookie: String? = null) = server.enqueue(
        MockResponse.Builder().code(code).body(body).apply { cookie?.let { addHeader("Set-Cookie", it) } }.build(),
    )

    private fun stored(id: String) = AccountCredentials.load(store, id)

    @Test
    fun `the cloud with a second factor`() = runBlocking {
        answer("""{"second_factor_required":true}""", cookie = "frameos_signin_pending=p; Path=/")
        val step = assertIs<CloudStep.SecondFactor>(auth.cloudSignIn(url, " me@example.com ", "pw"))
        assertEquals("me@example.com", JsonValue.parse(server.takeRequest().body!!.utf8())["email"].string)

        answer(cookie = "session=s; Path=/")
        answer("""{"email":"Me@example.com"}""")
        val signedIn = auth.cloudSecondFactor(step, " 123456 ")
        assertEquals("Me@example.com", signedIn.account.email)
        // The sign-in's own short-lived cookie stays behind; the session goes along.
        assertEquals(listOf("session"), stored(signedIn.account.id)?.cookies?.map { it.name })
        assertEquals("frameos_signin_pending=p", server.takeRequest().headers["Cookie"])
    }

    @Test
    fun `a refused sign-in keeps nothing`() = runBlocking {
        answer("""{"error":"invalid_credentials"}""", 401, cookie = "session=s; Path=/")
        assertEquals("That email and password do not match.", assertFailsWith<ApiError> { auth.cloudSignIn(url, "a@b.c", "no") }.message)
    }

    @Test
    fun `a backend gives a year-long token, and a project`() = runBlocking {
        answer("""{"access_token":"jwt"}""", cookie = "frameos_session=s; Path=/; HttpOnly")
        answer("""{"projects":[{"id":4}]}""")
        answer("""{"token":"fb_api_x","api_token":{"id":11}}""")
        answer("""{"email":"owner@example.com"}""")
        val signedIn = auth.backendSignIn(url, "owner@example.com", "p w&")
        assertEquals("username=owner%40example.com&password=p%20w%26&grant_type=password", server.takeRequest().body!!.utf8())
        assertEquals("Bearer jwt", server.takeRequest().headers["Authorization"])
        assertEquals("FrameOS Android app", JsonValue.parse(server.takeRequest().body!!.utf8())["name"].string)
        assertEquals(4, signedIn.account.projectId)
        val kept = stored(signedIn.account.id)
        assertEquals(listOf("fb_api_x", "11"), listOf(kept?.bearer, kept?.apiTokenId))
        assertEquals(listOf("frameos_session"), kept?.cookies?.map { it.name })

        // And signing out ends both, and forgets them.
        server.takeRequest()
        repeat(2) { answer() }
        auth.signOut(signedIn.client)
        assertEquals("/api/logout", server.takeRequest().url.encodedPath)
        assertEquals("DELETE /api/user/api_tokens/11", server.takeRequest().let { "${it.method} ${it.url.encodedPath}" })
        assertNull(stored(signedIn.account.id))
        assertNull(signedIn.client.currentCredentials.bearer)
        assertEquals(emptyList(), signedIn.client.cookies())
    }

    @Test
    fun `an older backend without tokens keeps the login`() = runBlocking {
        answer("""{"access_token":"jwt"}""")
        answer("""{"projects":[{"id":1}]}""")
        answer("""{"detail":"Not Found"}""", 404)
        answer("""{"email":"a@b.c"}""")
        assertEquals("jwt", stored(auth.backendSignIn(url, "a@b.c", "pw").account.id)?.bearer)
    }

    @Test
    fun `pkce is RFC 7636's S256`() {
        // RFC 7636, appendix B; the cloud's test (app-sign-in.test.ts) uses the same pair.
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", CloudWebSignIn.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
        val verifier = CloudWebSignIn.randomToken()
        assertTrue(Regex("[A-Za-z0-9_-]{43}").matches(verifier))
        assertNotEquals(verifier, CloudWebSignIn.randomToken())
    }

    @Test
    fun `opens the authorize route with its challenge`() {
        val request = CloudWebSignIn(Account.defaultCloudUrl, CloudWebSignIn.Provider.GOOGLE, reauth = true, link = false, state = "s1")
        assertEquals("/api/auth/app/authorize", request.url.encodedPath)
        assertEquals(
            mapOf(
                "code_challenge" to CloudWebSignIn.challenge(request.verifier), "code_challenge_method" to "S256", "state" to "s1",
                "provider" to "google", "reauth" to "1",
            ),
            request.url.queryParameterNames.associateWith { request.url.queryParameter(it) },
        )
        // The verifier itself never leaves the app until the token exchange.
        assertFalse(request.verifier in request.url.toString())
        val plain = CloudWebSignIn("http://localhost:3000".toHttpUrl(), link = false).url
        assertEquals(3000, plain.port)
        assertEquals(setOf("code_challenge", "code_challenge_method", "state"), plain.queryParameterNames)
    }

    @Test
    fun `comes back through the cloud's App Link`() {
        val request = CloudWebSignIn(Account.defaultCloudUrl, state = "s1")
        assertEquals("link", request.url.queryParameter("return"))
        assertEquals("https://cloud.frameos.net/api/auth/app/signed-in", request.callback)
        assertEquals("c", request.code("https://cloud.frameos.net/api/auth/app/signed-in?code=c&state=s1"))
        assertEquals("c", request.code("HTTPS://Cloud.FrameOS.net:443/api/auth/app/signed-in?state=s1&code=c"))
        for (callback in listOf(
            "frameos://sign-in?code=c&state=s1",
            "https://cloud.frameos.net.evil.example/api/auth/app/signed-in?code=c&state=s1",
            "https://cloud.frameos.net:8443/api/auth/app/signed-in?code=c&state=s1",
            "http://cloud.frameos.net/api/auth/app/signed-in?code=c&state=s1",
            "https://cloud.frameos.net/api/auth/app/signed-in/x?code=c&state=s1",
            "https://cloud.frameos.net/api/auth/app/signed-in?code=c&state=s2",
        )) {
            assertEquals("invalid_state", assertFailsWith<ApiError>(callback) { request.code(callback) }.code, callback)
        }
        assertEquals("cancelled", assertFailsWith<ApiError> { request.code("${request.callback}?error=access_denied&state=s1") }.code)
    }

    @Test
    fun `reads the callback`() {
        val request = CloudWebSignIn(Account.defaultCloudUrl, link = false, state = "s1")
        assertEquals("abc.def", request.code("frameos://sign-in?code=abc.def&state=s1"))
        for ((callback, code) in mapOf(
            "frameos://sign-in?code=abc&state=other" to "invalid_state",
            "frameos://sign-in?code=abc" to "invalid_state",
            "https://evil.example/sign-in?code=abc&state=s1" to "invalid_state",
            "nonsense" to "invalid_state",
            "frameos://sign-in.evil?code=abc&state=s1" to "invalid_state",
            "https://cloud.frameos.net/api/auth/app/signed-in?code=abc&state=s1" to "invalid_state",
            "frameos://sign-in?error=access_denied&state=s1" to "cancelled",
            "frameos://sign-in?error=invalid_request&state=s1" to "invalid_request",
            "frameos://sign-in?state=s1" to "invalid_grant",
        )) {
            assertEquals(code, assertFailsWith<ApiError>(callback) { request.code(callback) }.code, callback)
        }
    }

    /** Confirming it is you in a browser signed in as someone else must not replace the account's own session. */
    @Test
    fun `another account's session is not kept`() = runBlocking {
        val mine = Account(PlaneKind.CLOUD, url, "me@example.com")
        val session = StoredCookie("session", "mine", url.host, "/", null, secure = false, httpOnly = true, hostOnly = true)
        AccountCredentials(cookies = listOf(session)).save(store, mine.id)
        val request = CloudWebSignIn(url, reauth = true, link = false, state = "s1")
        answer("""{"email":"other@example.com"}""", cookie = "session=other; Path=/")
        answer()
        val error = assertFailsWith<ApiError> { auth.cloudFinishWebSignIn(request, "frameos://sign-in?code=c&state=s1", expecting = mine) }
        assertEquals("other_account", error.code)
        assertEquals(request.verifier, JsonValue.parse(server.takeRequest().body!!.utf8())["code_verifier"].string)
        assertEquals("/api/auth/logout" to "session=other", server.takeRequest().let { it.url.encodedPath to it.headers["Cookie"] })
        assertEquals(listOf(session), stored(mine.id)?.cookies)

        // The right one replaces it, under the same account.
        answer("""{"email":"ME@example.com"}""", cookie = "session=fresh; Path=/; HttpOnly")
        answer("""{"email":"me@example.com"}""")
        val signedIn = auth.cloudFinishWebSignIn(request, "frameos://sign-in?code=c&state=s1", expecting = mine)
        assertEquals(mine.id, signedIn.account.id)
        assertEquals(listOf("fresh"), stored(mine.id)?.cookies?.map { it.value })
    }
}
