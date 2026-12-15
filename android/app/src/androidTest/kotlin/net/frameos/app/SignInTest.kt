package net.frameos.app

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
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
 * A self-hosted backend through the screens, end to end on the phone: sign
 * in, its frame on the list, the frame's page and Activate, the accounts.
 * The backend is a stand-in on the phone itself, over plain http as a home
 * backend is (network_security_config.xml).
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
            "/api/projects/1/frames" to """{"frames":[$KITCHEN]}""",
            "/api/projects/1/frames/1" to """{"frame":$KITCHEN}""",
            "/api/projects/1/frames/1/states" to """{"sceneId":"clock","states":{}}""",
            "/api/projects/1/frames/1/commands" to """{"commands":[]}""",
            "/api/projects/1/frames/1/event/setCurrentScene" to """{"status":"queued"}""",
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

    /**
     * A button pressed by its click action, not by a tap where it was drawn: on
     * a fresh Android 8 emulator the first field takes the focus at launch and
     * the keyboard slides in under the tap, moving the form.
     */
    private fun SemanticsNodeInteraction.press() = performSemanticsAction(SemanticsActions.OnClick)

    private fun shows(text: String, seconds: Long = 15, substring: Boolean = false) = compose.waitUntil(seconds * 1_000) {
        compose.onAllNodesWithText(text, substring = substring).fetchSemanticsNodes().isNotEmpty()
    }

    @Test
    fun signsInToABackend() {
        control("Sign in to a self-hosted backend").press()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Address").fetchSemanticsNodes().isNotEmpty() }
        // The scheme said: a random port that ends in 443 would be read as https.
        control("Address").performTextInput("http://127.0.0.1:${backend.port}")
        control("Email").performTextInput("owner@example.com")
        control("Password").performTextInput("hunter22")
        control("Sign in").press()

        // The frames: the backend's one, opened.
        shows("Kitchen")
        compose.onNodeWithText("Kitchen").press()
        shows("Render")
        shows("Photos")
        // Clock shows: Photos alone has Activate.
        shows("showing")
        compose.onNodeWithText("Activate").performScrollTo().press()
        shows("Queued.", seconds = 10, substring = true)
        compose.onNodeWithContentDescription("Back").press()

        // The accounts, from the account menu.
        shows("Frames")
        compose.onNodeWithContentDescription("Account: 127.0.0.1:${backend.port}").press()
        shows("Accounts", seconds = 5)
        compose.onNodeWithText("Accounts").press()
        shows("Signed in to 127.0.0.1:${backend.port} as owner@example.com.")
        control("Add a self-hosted backend").press()
        shows("Add account", seconds = 5)
    }

    private companion object {
        const val KITCHEN = """{"id":1,"name":"Kitchen","status":"ready","width":800,"height":480,"active_scene_id":"clock",
            "scenes":[{"id":"clock","name":"Clock"},{"id":"photos","name":"Photos"}]}"""
    }
}
