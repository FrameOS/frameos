package net.frameos.app

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.printToString
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.swipeUp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.After
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.BeforeClass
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
class TourTest : ScreenTest() {
    private val arguments = InstrumentationRegistry.getArguments()
    private fun argument(name: String, fallback: String = "") = arguments.getString(name)?.ifEmpty { null } ?: fallback

    private val backend = argument("tourBackend")
    private val shots = File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, "tour")

    companion object {
        /** The pictures of the run before go once, not before each test: the class's tests share the folder. */
        @BeforeClass
        @JvmStatic
        fun clearShots() {
            File(InstrumentationRegistry.getInstrumentation().targetContext.filesDir, "tour").deleteRecursively()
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

    private fun showsAny(vararg texts: String, seconds: Long = 20) = compose.waitUntil(seconds * 1_000) {
        texts.any { compose.onAllNodesWithText(it).fetchSemanticsNodes().isNotEmpty() }
    }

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

    /**
     * The battery sheet of a board on its cell ("Porch" on ios/bin/test-backend:
     * two weeks of readings). A backend's row carries no metrics: the charge
     * comes with the frame's newest readings.
     */
    @Test
    fun batteryOfABoardOnItsCell() {
        try {
            signIn(shoot = false)
            showsAny("Active", "Inactive", seconds = 30)
            row("Porch").press()
            shows("Add scene")
            val battery = SemanticsMatcher("the battery") {
                it.config.getOrNull(SemanticsActions.OnClick)?.label == "Show the battery's history and forecast"
            }
            compose.waitUntil(30_000) { compose.onAllNodes(battery).fetchSemanticsNodes().isNotEmpty() }
            compose.onNode(battery).press()
            shows("At this pace", seconds = 30, substring = true)
            Thread.sleep(2_000)
            shot("v11 battery")
            // The sheet pulled up, the wake interval moved to its end, and the links below.
            compose.onNode(hasContentDescription("Battery charge history and forecast")).performTouchInput { swipeUp() }
            Thread.sleep(1_000)
            val interval = compose.onNode(hasContentDescription("Wake interval for the forecast"))
            interval.performScrollTo()
            shot("v12 battery, forecast")
            interval.performSemanticsAction(SemanticsActions.SetProgress) { setProgress -> check(setProgress(1_000f)) }
            shows("Set the scene's refresh interval to make it so", substring = true)
            shot("v13 battery, another interval")
            compose.onNodeWithText("Open metrics").performScrollTo()
            shot("v14 battery, lower")
        } catch (failure: Throwable) {
            shot("zz failed battery")
            File(shots, "zz-failed-battery.txt").writeText(compose.onRoot(useUnmergedTree = true).printToString(maxDepth = Int.MAX_VALUE))
            throw failure
        }
    }

    private fun signIn(shoot: Boolean = true) {
        compose.onNodeWithText("Sign in to a self-hosted backend").performScrollTo().press()
        shows("Address", seconds = 5)
        field("Address").performScrollTo().performTextInput(backend)
        field("Email").performScrollTo().performTextInput(argument("tourEmail", "tester@example.com"))
        field("Password").performScrollTo().performTextInput(argument("tourPassword", "frameos-test-1"))
        if (shoot) shot("b10 sign in")
        compose.onNodeWithText("Sign in").performScrollTo().press()
    }

    private fun tour() {
        val frame = argument("tourFrame", "Kitchen")
        val scene = argument("tourScene", "Analog clock face")

        // Signing in.
        signIn()

        // The frames, as cards and as a list (the one to open may be below
        // the fold: a list makes only the rows in view).
        showsAny("Active", "Inactive", seconds = 30)
        Thread.sleep(3_000) // the pictures
        shot("b11 frames")
        compose.onNodeWithContentDescription("Show as a list").press()
        Thread.sleep(1_000)
        shot("b11b frames list")
        compose.onNodeWithContentDescription("Show as cards").press()

        // Add frame: what there is to add here, an adoption (of a frame that
        // is not there), and a virtual frame, made.
        compose.onNodeWithContentDescription("Add frame").press()
        shows("Adopt a frame that already runs")
        shot("b11c add frame")
        row("Adopt a frame that already runs").press()
        shows("This backend, as seen from the frame")
        field("Frame address").performTextInput("127.0.0.1:9 123 456")
        shot("b11d adopt a frame")
        fill("Backend address", "10.0.0.5:8989")
        row("Adopt frame").press()
        shows("127.0.0.1:9", seconds = 40, substring = true)
        shot("b11e nothing answers there")
        back()
        row("Virtual frame").press()
        shows("Create frame")
        shot("b11f virtual frame")
        row("Create frame").press()
        shows("Virtual frame is ready", seconds = 40)
        shot("b11g virtual frame, its link")
        row("Open frame").press()
        shows("Add scene")
        back()
        showsAny("Active", "Inactive")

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
