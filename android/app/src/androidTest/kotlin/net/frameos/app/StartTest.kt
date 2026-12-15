package net.frameos.app

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The app opens, on whatever Android runs this: on the sign-in screen, signed out. */
@RunWith(AndroidJUnit4::class)
class StartTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    @Before
    fun signedOut() = signOutEverywhere()

    @Test
    fun opens() {
        compose.onNodeWithText("Control your frames, scenes and photos.").assertIsDisplayed()
        // Below the fold on a phone: the form scrolls. On a fresh Android 8
        // the first field takes the focus at launch and the keyboard slides in
        // after the scroll, moving the form: scrolled to again until it shows.
        compose.waitUntil(10_000) {
            runCatching { compose.onNodeWithText("Continue with Google").performScrollTo().assertIsDisplayed() }.isSuccess
        }
    }
}
