package net.frameos.app

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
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
 * in, its frame on the list, the frame's page, a scene's page and Activate
 * with a value, the frame's settings, files and logs, the other tabs, and
 * the accounts in Settings.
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
            "/api/projects/1/frames/1/assets" to """{"assets":[{"path":"/srv/assets/notes.txt","size":12,"is_dir":false}]}""",
            "/api/projects/1/frames/1/logs" to
                """{"logs":[{"id":1,"frame_id":1,"timestamp":"2026-12-15T10:00:00Z","type":"webhook","line":"{\"event\":\"render:done\"}"}]}""",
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

    /** A row of a long page, scrolled to: a list makes only the rows in view. */
    private fun row(text: String): SemanticsNodeInteraction {
        // The page before has slid away: one list, and the row of that name in it (the tab bar may say it too).
        compose.waitForIdle()
        compose.onAllNodes(hasScrollToNodeAction()).onFirst().performScrollToNode(hasText(text))
        return compose.onNode(hasText(text) and hasAnyAncestor(hasScrollToNodeAction()))
    }

    /** A tab of the bar under the pages. */
    private fun tab(title: String) = compose.onNode(hasText(title) and hasAnyAncestor(hasTestTag(TAB_BAR))).press()

    private fun back() = compose.onNodeWithContentDescription("Back").press()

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
        shows("showing")

        // A scene's page: its form, and Activate with what was typed.
        row("Photos").press()
        shows("Album")
        compose.waitForIdle()
        compose.onNodeWithText("Album").performTextInput("Holidays")
        row("Activate").press()
        shows("Queued.", seconds = 10, substring = true)

        // The frame's pages.
        row("Settings").press()
        shows("Rotation")
        back()
        // A sheet opens whole (Button actions' Add), and Cancel closes it.
        row("Button actions").press()
        shows("Buttons and swipes")
        compose.onNodeWithText("Add").press()
        shows("A swipe", seconds = 5)
        compose.onNodeWithText("Cancel").press()
        compose.waitUntil(5_000) { compose.onAllNodesWithText("A swipe").fetchSemanticsNodes().isEmpty() }
        back()
        row("Files").press()
        shows("notes.txt")
        back()
        row("Logs").press()
        shows("render:done")
        back()
        // The frame's page by its title: its list comes back where it was
        // scrolled to, and the tiles at its top are no longer made.
        shows("Kitchen")
        back()

        // The other tabs, and the accounts in Settings.
        shows("Frames")
        tab("Scenes")
        shows("Store")
        tab("AI")
        shows("New chat")
        tab("Settings")
        shows("Signed in as")
        shows("127.0.0.1:${backend.port}")
        row("Add a self-hosted backend").press()
        shows("Add account", seconds = 5)
    }

    private companion object {
        const val KITCHEN = """{"id":1,"name":"Kitchen","status":"ready","width":800,"height":480,"active_scene_id":"clock",
            "scenes":[{"id":"clock","name":"Clock"},
                {"id":"photos","name":"Photos","fields":[{"name":"album","label":"Album","type":"string","access":"public"}]}]}"""
    }
}
