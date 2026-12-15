package net.frameos.kit.services

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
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
        val old = signIn("a@example.com").also(accounts::add).account
        val new = signIn("a@example.com").also(accounts::add).account
        assertEquals(listOf(new), accounts.states.value.accounts)
        assertNull(AccountCredentials.load(secrets, old.id))
    }

    @Test
    fun `signing out ends the session and forgets the account`() = runBlocking {
        val accounts = Accounts(prefs, host)
        val first = signIn("a@example.com").also(accounts::add).account
        val second = signIn("b@example.com").also(accounts::add).account
        repeat(2) { answer() }
        accounts.signOut(second)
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

    private fun State(signedOut: Account) = Accounts.State(emptyList(), null, signedOut)
}
