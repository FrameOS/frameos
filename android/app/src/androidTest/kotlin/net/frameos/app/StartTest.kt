package net.frameos.app

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The app opens, on whatever Android runs this. */
@RunWith(AndroidJUnit4::class)
class StartTest {
    @get:Rule
    val compose = createAndroidComposeRule<MainActivity>()

    @Test
    fun opens() {
        compose.onNodeWithText("FrameOS ${BuildConfig.VERSION_NAME}").assertIsDisplayed()
    }
}
