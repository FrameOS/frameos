package net.frameos.app

import androidx.lifecycle.SavedStateHandle
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.MemoryStore
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.services.Accounts
import net.frameos.kit.services.CloudWebSignIn

/** The sign-in screen's model against a plane of its own: each way in, and the web's way back. */
@OptIn(ExperimentalCoroutinesApi::class)
class SignInModelTest {
    private val server = MockWebServer()
    private val answers = mutableMapOf<String, String>()
    private val host = KitHost(MemoryStore())
    private val accounts = Accounts(MemoryStore(), host)
    private val returns = MutableStateFlow<WebSignInReturn?>(null)

    @BeforeTest
    fun start() {
        Dispatchers.setMain(Dispatchers.Unconfined)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = answers[request.url.encodedPath] ?: return MockResponse(code = 404, body = """{"detail":"Not Found"}""")
                return MockResponse.Builder().body(body).addHeader("Set-Cookie", "session=s; Path=/").build()
            }
        }
        server.start()
    }

    @AfterTest
    fun stop() {
        server.close()
        Dispatchers.resetMain()
    }

    private fun model(saved: SavedStateHandle = SavedStateHandle(), debug: Boolean = true) =
        SignInModel(host, accounts, saved, returns, debug)

    /** The work runs on the HTTP client's threads: wait for it to end. */
    private fun SignInModel.settled(): SignInModel {
        val until = System.currentTimeMillis() + 10_000
        Thread.sleep(50)
        while (busy && System.currentTimeMillis() < until) Thread.sleep(20)
        return this
    }

    private val address get() = "${server.hostName}:${server.port}"

    @Test
    fun `an empty backend makes its first account`() {
        answers["/api/has_first_user"] = """{"has_first_user":false}"""
        answers["/api/signup"] = """{"access_token":"jwt"}"""
        answers["/api/projects"] = """{"projects":[{"id":1}]}"""
        answers["/api/user"] = """{"email":"owner@example.com"}"""
        val model = model()
        model.useBackend()
        model.changeBackendAddress(address)
        val until = System.currentTimeMillis() + 5_000
        while (!model.backendNeedsSignUp && System.currentTimeMillis() < until) Thread.sleep(50)
        assertEquals("Create account", model.submitTitle)

        model.email = "owner@example.com"
        model.password.edit { replace(0, length, "short") }
        assertFalse(model.canSubmit, "eight characters for a new account")
        model.password.edit { replace(0, length, "long enough") }
        model.submit()
        model.settled()
        assertNull(model.error)
        assertTrue(model.signedIn)
        assertEquals("", model.password.text.toString())
        assertEquals(PlaneKind.BACKEND to "owner@example.com", accounts.states.value.current?.let { it.kind to it.email })
    }

    @Test
    fun `plain http beyond the local network is said`() {
        val model = model()
        model.changeBackendAddress("frames.example.com")
        assertNotNull(model.backendAddressWarning)
        model.changeBackendAddress("frames.local")
        assertNull(model.backendAddressWarning)
    }

    @Test
    fun `the cloud asks for the second factor`() {
        answers["/api/auth/login"] = """{"second_factor_required":true}"""
        val model = model()
        model.cloudAddress = "http://$address"
        model.email = "me@example.com"
        model.password.edit { append("pw") }
        model.submit()
        model.settled()
        assertEquals(SignInModel.Step.CLOUD_CODE, model.step)
        assertEquals("Verify", model.submitTitle)

        answers["/api/auth/second-factor/code"] = "{}"
        answers["/api/account/security"] = """{"email":"me@example.com"}"""
        model.code = "123456"
        model.submit()
        model.settled()
        assertTrue(model.signedIn)
        assertEquals("me@example.com", accounts.states.value.current?.email)
    }

    @Test
    fun `the web's sign-in comes back where this build can be reached`() {
        val release = model(debug = false)
        assertTrue(release.webSignInOffered, "the default cloud, through its App Link")
        assertEquals(true, release.startWebSignIn(CloudWebSignIn.Provider.APPLE)?.link)
        release.cloudAddress = "http://$address"
        assertFalse(release.webSignInOffered, "no App Link names a cloud on a laptop")
        assertNull(release.startWebSignIn(null))
        val debug = model(debug = true).apply { cloudAddress = "http://$address" }
        assertEquals(false, debug.startWebSignIn(null)?.link, "a development build takes the scheme")
    }

    /** Android may end the app while the browser shows: the verifier is kept, and the code spent with it. */
    @Test
    fun `a web sign-in outlives the app`() {
        answers["/api/auth/app/token"] = """{"ok":true,"email":"me@example.com"}"""
        answers["/api/account/security"] = """{"email":"me@example.com"}"""
        val saved = SavedStateHandle()
        val before = model(saved).apply { cloudAddress = "http://$address" }
        val request = assertNotNull(before.startWebSignIn(CloudWebSignIn.Provider.GOOGLE))
        // What Android keeps of the screen, and the screen gone with the app.
        val restored = SavedStateHandle(saved.keys().associateWith { saved.get<Any>(it) })
        before.noBrowser()

        val again = model(restored)
        returns.value = WebSignInReturn.Closed
        again.settled()
        assertFalse(again.signedIn, "a closed tab ends nothing: a link may still come")
        returns.value = WebSignInReturn.Came("frameos://sign-in?code=c&state=${request.state}")
        again.settled()
        assertNull(again.error)
        assertTrue(again.signedIn)
        val exchanged = generateSequence { server.takeRequest(0, java.util.concurrent.TimeUnit.SECONDS) }
            .first { it.url.encodedPath == "/api/auth/app/token" }
        assertTrue(request.verifier in exchanged.body!!.utf8())

        // Spent: nothing more comes of another return, and the next screen starts afresh.
        returns.value = WebSignInReturn.Came("frameos://sign-in?code=c&state=${request.state}")
        assertNull(again.settled().error)
        again.reset()
        assertFalse(again.signedIn)
        assertEquals(SignInModel.Step.CLOUD, again.step)
    }

    /** Two screens (the first, and "Add account"): the one with a sign-in in flight takes the way back. */
    @Test
    fun `the way back goes to the screen that asked`() {
        answers["/api/auth/app/token"] = """{"ok":true,"email":"me@example.com"}"""
        answers["/api/account/security"] = """{"email":"me@example.com"}"""
        val idle = model()
        val asking = model().apply { cloudAddress = "http://$address" }
        val request = assertNotNull(asking.startWebSignIn(null))
        returns.value = WebSignInReturn.Came("frameos://sign-in?code=c&state=${request.state}")
        asking.settled()
        assertTrue(asking.signedIn)
        assertFalse(idle.signedIn)
        assertNull(returns.value)
    }

    /** One that answers another request (a confirmation of the cloud's sudo mode waits too) is left for it. */
    @Test
    fun `a way back for another request is not taken`() {
        val saved = SavedStateHandle()
        val model = model(saved)
        model.cloudAddress = "http://$address"
        model.startWebSignIn(null)
        val stray = WebSignInReturn.Came("frameos://sign-in?code=c&state=someone-else")
        returns.value = stray
        assertNull(model.settled().error)
        assertFalse(model.signedIn)
        assertEquals(stray, returns.value)
    }
}
