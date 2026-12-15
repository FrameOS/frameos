package net.frameos.app

import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A sign-in to a self-hosted backend through the screen, end to end on the
 * phone: the backend is a stand-in on the phone itself, over plain http as a
 * home backend is (network_security_config.xml).
 */
@RunWith(AndroidJUnit4::class)
class SignInTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    private val backend = MockWebServer()

    @Before
    fun start() {
        signOutEverywhere()
        val answers = mapOf(
            "/api/has_first_user" to """{"has_first_user":true}""",
            "/api/login" to """{"access_token":"jwt","token_type":"bearer"}""",
            "/api/projects" to """{"projects":[{"id":1}]}""",
            "/api/user/api_tokens" to """{"token":"fb_api_device","api_token":{"id":3}}""",
            "/api/user" to """{"email":"owner@example.com"}""",
            "/api/logout" to "{}",
            "/api/user/api_tokens/3" to "{}",
        )
        backend.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) =
                MockResponse(code = if (answers.containsKey(request.url.encodedPath)) 200 else 404, body = answers[request.url.encodedPath] ?: "{}")
        }
        backend.start()
    }

    @After
    fun stop() {
        signOutEverywhere()
        backend.close()
    }

    /** The form scrolls on a phone: each control is brought into view before it is used. */
    private fun control(text: String) = compose.onNodeWithText(text).performScrollTo()

    @Test
    fun signsInToABackend() {
        control("Sign in to a self-hosted backend").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Address").fetchSemanticsNodes().isNotEmpty() }
        // The scheme said: a random port that ends in 443 would be read as https.
        control("Address").performTextInput("http://127.0.0.1:${backend.port}")
        control("Email").performTextInput("owner@example.com")
        control("Password").performTextInput("hunter22")
        control("Sign in").performClick()
        compose.waitUntil(15_000) {
            compose.onAllNodesWithText("Signed in to 127.0.0.1:${backend.port} as owner@example.com.").fetchSemanticsNodes().isNotEmpty()
        }
        control("Add a self-hosted backend").performClick()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Add account").fetchSemanticsNodes().isNotEmpty() }
    }
}
