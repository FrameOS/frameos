package net.frameos.app

import android.graphics.Bitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.printToString
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.After
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The whole app against a real backend, a picture of every screen on the
 * way (the iOS app's TourUITests): sign in, the frames, a frame, a scene from
 * the store installed and shown, its page, every page of the frame, and the
 * tabs. `android/bin/ui-test` runs it when FRAMEOS_UITEST_BACKEND names a
 * backend (`ios/bin/test-backend` makes one), and copies the pictures to
 * android/shots/tour. Skipped when no backend is named.
 */
@RunWith(AndroidJUnit4::class)
class TourTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    private val arguments = InstrumentationRegistry.getArguments()
    private fun argument(name: String, fallback: String = "") = arguments.getString(name)?.ifEmpty { null } ?: fallback

    private val backend = argument("tourBackend")
    private val shots by lazy {
        File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, "tour").apply {
            deleteRecursively()
            mkdirs()
        }
    }

    @Before
    fun start() {
        assumeTrue("no backend named (tourBackend)", backend.isNotEmpty())
        signOutEverywhere()
    }

    @After
    fun stop() {
        if (backend.isNotEmpty()) signOutEverywhere()
    }

    /** The whole screen, the system's bars and all, as the store shows it. */
    private fun shot(name: String) {
        compose.waitForIdle()
        // A page that just came is drawn a frame or two after Compose is idle.
        Thread.sleep(700)
        val screen: Bitmap = InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot() ?: return
        // No spaces: bin/ui-test lists the pictures through the shell.
        File(shots, name.replace(' ', '-') + ".png").outputStream().use { screen.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun SemanticsNodeInteraction.press() = performSemanticsAction(SemanticsActions.OnClick)

    private fun shows(text: String, seconds: Long = 20, substring: Boolean = false) = compose.waitUntil(seconds * 1_000) {
        compose.onAllNodesWithText(text, substring = substring).fetchSemanticsNodes().isNotEmpty()
    }

    private fun showsAny(vararg texts: String, seconds: Long = 20) = compose.waitUntil(seconds * 1_000) {
        texts.any { compose.onAllNodesWithText(it).fetchSemanticsNodes().isNotEmpty() }
    }

    /**
     * A row of the page's list, scrolled to (a list makes only the rows in
     * view; the tab bar may say the same). Never a field: the store's search
     * holds the very name of the scene it finds.
     */
    private fun listed(text: String, substring: Boolean = false) =
        hasText(text, substring = substring) and !hasSetTextAction() and hasAnyAncestor(hasScrollToNodeAction())

    private fun row(text: String, substring: Boolean = false): SemanticsNodeInteraction {
        compose.waitForIdle()
        compose.onAllNodes(hasScrollToNodeAction()).onFirst().performScrollToNode(hasText(text, substring = substring) and !hasSetTextAction())
        return compose.onNode(listed(text, substring))
    }

    private fun tab(title: String) = compose.onNode(hasText(title) and hasAnyAncestor(hasTestTag(TAB_BAR))).press()

    private fun back() = compose.onNodeWithContentDescription("Back").press()

    private fun field(label: String): SemanticsNodeInteraction = compose.onNode(hasText(label) and hasSetTextAction())

    @Test
    fun tourOfABackend() {
        try {
            tour()
        } catch (failure: Throwable) {
            // What the screen showed when it stopped, as a picture and as the text Compose holds.
            shot("zz failed")
            File(shots, "zz-failed.txt").writeText(compose.onRoot(useUnmergedTree = true).printToString(maxDepth = Int.MAX_VALUE))
            throw failure
        }
    }

    private fun tour() {
        val frame = argument("tourFrame", "Kitchen")
        val scene = argument("tourScene", "Analog clock face")

        // Signing in.
        compose.onNodeWithText("Sign in to a self-hosted backend").performScrollTo().press()
        shows("Address", seconds = 5)
        field("Address").performScrollTo().performTextInput(backend)
        field("Email").performScrollTo().performTextInput(argument("tourEmail", "tester@example.com"))
        field("Password").performScrollTo().performTextInput(argument("tourPassword", "frameos-test-1"))
        shot("b10 sign in")
        compose.onNodeWithText("Sign in").performScrollTo().press()

        // The frames, as cards and as a list (the one to open may be below
        // the fold: a list makes only the rows in view).
        showsAny("Active", "Inactive", seconds = 30)
        Thread.sleep(3_000) // the pictures
        shot("b11 frames")
        compose.onNodeWithContentDescription("Show as a list").press()
        Thread.sleep(1_000)
        shot("b11b frames list")
        compose.onNodeWithContentDescription("Show as cards").press()

        // One frame.
        row(frame).press()
        shows("Add scene")
        Thread.sleep(2_000)
        shot("b12 frame")

        // A scene from the store, installed and shown.
        if (compose.onAllNodes(listed(scene)).fetchSemanticsNodes().isEmpty()) {
            row("Add scene").press()
            shows("Store")
            Thread.sleep(3_000)
            shot("b13 add scene")
            row("Generate scene").press()
            showsAny("Before you chat", "Describe the scene you want, and the AI makes it for this frame.", seconds = 10)
            shot("b13a generate scene")
            back()
            shows("Store")
            // The page's one field: its search.
            compose.onAllNodes(hasSetTextAction()).onFirst().performTextInput(scene)
            compose.waitUntil(40_000) {
                compose.onAllNodes(listed(scene)).fetchSemanticsNodes().isNotEmpty()
            }
            Thread.sleep(2_000)
            shot("b13b search")
            row(scene).press()
            shows("Install & activate")
            shot("b14 install")
            compose.onNodeWithText("Install & activate").press()
            // Back on the frame's page (the store's "Store" gone) with the scene on its list.
            compose.waitUntil(120_000) {
                compose.onAllNodesWithText("Install & activate").fetchSemanticsNodes().isEmpty() &&
                    compose.onAllNodesWithText("Store").fetchSemanticsNodes().isEmpty() &&
                    compose.onAllNodes(listed(scene)).fetchSemanticsNodes().isNotEmpty()
            }
        }
        Thread.sleep(8_000) // the frame renders it
        shot("b15 frame with scene")

        // The scene's own page (its name the title, in no list): its picture
        // and form, then lower, Activate.
        row(scene).press()
        compose.waitUntil(20_000) {
            compose.onAllNodes(hasText(scene) and !hasAnyAncestor(hasScrollToNodeAction())).fetchSemanticsNodes().isNotEmpty()
        }
        Thread.sleep(2_000)
        shot("b16 scene")
        compose.waitUntil(20_000) {
            runCatching {
                compose.onAllNodes(hasScrollToNodeAction()).onFirst().performScrollToNode(hasText("Activate") or hasText("Apply"))
            }.isSuccess
        }
        shot("b17 scene, lower")
        back()

        // Every page linked from the frame, then back.
        for ((title, name) in listOf(
            "Settings" to "b20 frame settings", "Schedule" to "b21 schedule", "Button actions" to "b22 button actions",
            "Files" to "b23 files", "Logs" to "b24 logs", "Metrics" to "b25 metrics",
            "Generate scene" to "b26a generate scene", "Ask AI about this frame" to "b26 frame chat",
        )) {
            row(title).press()
            Thread.sleep(3_000)
            shot(name)
            back()
            // The frame's page by its title: its list comes back scrolled, the tiles at its top not made.
            shows(frame)
        }
        back()

        // The tabs.
        shows("Frames")
        tab("Scenes")
        shows("Store")
        Thread.sleep(3_000)
        shot("b30 scenes")
        tab("Photos")
        Thread.sleep(2_000)
        shot("b31 photos")
        tab("AI")
        shows("New chat")
        shot("b32 ai")
        tab("Settings")
        shows("Signed in as")
        shot("b33 settings")
    }
}
