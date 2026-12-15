package net.frameos.kit.services

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertTrue
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import mockwebserver3.MockWebServer
import net.frameos.kit.core.Account
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.MemoryStore
import net.frameos.kit.core.PlaneKind

/** The accounts the app keeps: added, shown, replaced, signed out, let go when the plane says so. */
class AccountsTest {
    private val server = MockWebServer()
    private val prefs = MemoryStore()
    private val secrets = MemoryStore()
    private val host = KitHost(secrets)

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    private fun answer(body: String = "{}", code: Int = 200) = server.enqueue(MockResponse(code = code, body = body))

    /** A backend sign-in, its token stored as the app's would be. */
    private suspend fun signIn(email: String): SignedIn {
        answer("""{"access_token":"jwt-$email"}""")
        answer("""{"projects":[{"id":1}]}""")
        answer("""{"token":"fb_api_$email","api_token":{"id":7}}""")
        answer("""{"email":"$email"}""")
        return AuthService(host).backendSignIn(server.url("/"), email, "pw")
    }

    @Test
    fun `accounts are kept, shown and come back after a relaunch`() = runBlocking {
        val accounts = Accounts(prefs, host)
        accounts.restore()
        assertNull(accounts.states.value.current)
        val first = signIn("a@example.com").also(accounts::add).account
        val second = signIn("b@example.com").also(accounts::add).account
        assertEquals(listOf(first, second), accounts.states.value.accounts)
        assertEquals(second, accounts.states.value.current)
        accounts.activate(first)

        val again = Accounts(prefs, host).apply { restore() }
        assertEquals(listOf(first, second), again.states.value.accounts)
        assertEquals(first, again.states.value.current)
        assertEquals("fb_api_a@example.com", again.client(first).currentCredentials.bearer)
        assertEquals(PlaneKind.BACKEND, again.service?.kind)
    }

    @Test
    fun `signing in again replaces the account, and forgets the old token`() = runBlocking {
        val accounts = Accounts(prefs, host)
        val first = signIn("a@example.com").also(accounts::add)
        val old = first.account
        val new = signIn("a@example.com").also(accounts::add).account
        assertEquals(listOf(new), accounts.states.value.accounts)
        assertNull(AccountCredentials.load(secrets, old.id))
        // What the old client still does writes nothing over the new session.
        assertTrue(first.client.retired)
        assertFalse(accounts.client(new).retired)
    }

    @Test
    fun `an account deleted on the plane is forgotten here, with nothing sent`() = runBlocking {
        val accounts = Accounts(prefs, host)
        val first = signIn("a@example.com").also(accounts::add)
        val second = signIn("b@example.com").also(accounts::add)
        val asked = server.requestCount
        accounts.deleted(second.account)
        assertEquals(asked, server.requestCount, "no sign-out: the account is gone")
        assertEquals(listOf(first.account), accounts.states.value.accounts)
        assertEquals(first.account, accounts.states.value.current)
        assertNull(AccountCredentials.load(secrets, second.account.id))
        assertTrue(second.client.retired)
    }

    @Test
    fun `signing out ends the session and forgets the account`() = runBlocking {
        val accounts = Accounts(prefs, host)
        val first = signIn("a@example.com").also(accounts::add).account
        val second = signIn("b@example.com").also(accounts::add).account
        repeat(2) { answer() }
        val client = accounts.client(second)
        accounts.signOut(second)
        assertTrue(client.retired, "nothing it still does puts the credentials back")
        assertEquals(listOf(first), accounts.states.value.accounts)
        assertEquals(first, accounts.states.value.current)
        assertNull(AccountCredentials.load(secrets, second.id))
        assertEquals(listOf(first), Accounts(prefs, host).apply { restore() }.states.value.accounts)

        // A plane that does not answer: the account goes all the same.
        server.close()
        accounts.signOut(first)
        assertEquals(emptyList(), accounts.states.value.accounts)
        assertNull(accounts.states.value.current)
    }

    @Test
    fun `an account the plane signed out is let go, and said so`() = runBlocking {
        val accounts = Accounts(prefs, host)
        val account = signIn("a@example.com").also(accounts::add).account
        answer("""{"detail":"Not authenticated"}""", 401)
        assertFailsWith<ApiError> { accounts.service!!.frames() }
        assertEquals(State(signedOut = account), accounts.states.value)
        assertNull(AccountCredentials.load(secrets, account.id))
        accounts.clearSignedOut()
        assertNull(accounts.states.value.signedOut)
    }

    /**
     * Confirming it is you through the web brings a fresh session for the same
     * account. The old one is signed out on the cloud, and its answer (a
     * cleared cookie) must not land over the fresh session in the store: the
     * iOS app's #1344, held here for the kit.
     */
    @Test
    fun `a confirmed session replaces the old one, and the old one's end does not undo it`() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.url.encodedPath) {
                "/api/auth/login" -> cookie("frameos_session=old; Path=/")
                "/api/auth/app/token" -> cookie("frameos_session=fresh; Path=/", """{"ok":true,"email":"me@example.com"}""")
                "/api/auth/logout" -> cookie("frameos_session=; Path=/; Max-Age=0")
                "/api/account/security" -> MockResponse(body = """{"email":"me@example.com"}""")
                else -> MockResponse(code = 404, body = "{}")
            }
        }
        val accounts = Accounts(prefs, host)
        val auth = AuthService(host)
        val done = auth.cloudSignIn(server.url("/"), "me@example.com", "pw") as CloudStep.Done
        accounts.add(done.signedIn)
        val account = done.signedIn.account
        val old = accounts.client(account)

        val request = CloudWebSignIn(server.url("/"), reauth = true, link = false, state = "s")
        val callback = "frameos://sign-in?code=c&state=s"
        assertTrue(request.answers(callback))
        assertFalse(request.answers("frameos://sign-in?code=c&state=other"))
        accounts.adopt(auth.cloudFinishWebSignIn(request, callback, expecting = account))

        assertTrue(old.retired)
        assertNotSame(old, accounts.client(account))
        assertEquals(1, accounts.states.value.sessions)
        assertEquals(listOf(account), accounts.states.value.accounts)
        val kept = AccountCredentials.load(secrets, account.id)!!.cookies.single { it.name == "frameos_session" }
        assertEquals("fresh", kept.value)
        // The old one asked the cloud to end its session.
        val paths = generateSequence { server.takeRequest(0, TimeUnit.SECONDS) }.map { it.url.encodedPath }.toList()
        assertTrue("/api/auth/logout" in paths, paths.toString())
    }

    private fun cookie(value: String, body: String = "{}") =
        MockResponse.Builder().body(body).addHeader("Set-Cookie", value).build()

    private fun State(signedOut: Account) = Accounts.State(emptyList(), null, signedOut)
}
