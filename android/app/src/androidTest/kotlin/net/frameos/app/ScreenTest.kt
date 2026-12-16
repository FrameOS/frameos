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
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.coroutines.runBlocking
import org.junit.Rule

/** A test that goes through the app's screens: finding what they show, pressing it, and a picture of one. */
abstract class ScreenTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    /** The sign-in form scrolls on a phone: each control is brought into view before it is used. */
    protected fun control(text: String) = compose.onNodeWithText(text).performScrollTo()

    protected fun field(label: String): SemanticsNodeInteraction = compose.onNode(hasText(label) and hasSetTextAction())

    /** [text] in the field of that label, in place of what it held. */
    protected fun fill(label: String, text: String) = field(label).performScrollTo().performTextReplacement(text)

    /**
     * A button pressed by its click action, not by a tap where it was drawn: on
     * a fresh Android 8 emulator the first field takes the focus at launch and
     * the keyboard slides in under the tap, moving the form.
     */
    protected fun SemanticsNodeInteraction.press() = performSemanticsAction(SemanticsActions.OnClick)

    /**
     * A row of the page's list (the tab bar may say the same). Never a field:
     * the store's search holds the very name of the scene it finds.
     */
    protected fun listed(text: String, substring: Boolean = false) =
        hasText(text, substring = substring) and !hasSetTextAction() and hasAnyAncestor(hasScrollToNodeAction())

    /** A row of a long page, scrolled to: a list makes only the rows in view. */
    protected fun row(text: String, substring: Boolean = false): SemanticsNodeInteraction {
        // The page before has slid away: one list, and the row of that name in it.
        compose.waitForIdle()
        compose.onAllNodes(hasScrollToNodeAction()).onFirst().performScrollToNode(hasText(text, substring = substring) and !hasSetTextAction())
        return compose.onNode(listed(text, substring))
    }

    /** A tab of the bar under the pages. */
    protected fun tab(title: String) = compose.onNode(hasText(title) and hasAnyAncestor(hasTestTag(TAB_BAR))).press()

    protected fun back() = compose.onNodeWithContentDescription("Back").press()

    protected fun shows(text: String, seconds: Long = 20, substring: Boolean = false) = compose.waitUntil(seconds * 1_000) {
        compose.onAllNodesWithText(text, substring = substring).fetchSemanticsNodes().isNotEmpty()
    }

    /** The whole screen, the system's bars and all, as the store shows it: files/tour, which bin/ui-test copies out. */
    protected fun shot(name: String) {
        compose.waitForIdle()
        // A page that just came is drawn a frame or two after Compose is idle.
        Thread.sleep(700)
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val screen: Bitmap = instrumentation.uiAutomation.takeScreenshot() ?: return
        val shots = File(instrumentation.targetContext.filesDir, "tour").apply { mkdirs() }
        // No spaces: bin/ui-test lists the pictures through the shell.
        File(shots, name.replace(' ', '-') + ".png").outputStream().use { screen.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}

/** Every account the app keeps signed out of: each test starts on the sign-in screen. */
fun signOutEverywhere() {
    val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as FrameOsApplication
    runBlocking { for (account in app.accounts.states.value.accounts) app.accounts.signOut(account) }
}
