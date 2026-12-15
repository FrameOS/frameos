package net.frameos.app

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking

/** Every account the app keeps signed out of: each test starts on the sign-in screen. */
fun signOutEverywhere() {
    val app = InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as FrameOsApplication
    runBlocking { for (account in app.accounts.states.value.accounts) app.accounts.signOut(account) }
}
