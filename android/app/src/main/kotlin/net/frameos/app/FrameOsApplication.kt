package net.frameos.app

import android.app.Application
import kotlinx.coroutines.flow.MutableStateFlow
import net.frameos.kit.core.KitHost
import net.frameos.kit.services.Accounts

/** What the whole app shares: the planes' clients, the accounts, the web sign-in's way back. */
class FrameOsApplication : Application() {
    lateinit var host: KitHost
        private set
    lateinit var accounts: Accounts
        private set

    /**
     * What the browser's sign-in tab came back with (MainActivity hands it
     * over, WebSignIn.kt), until the sign-in screen with a web sign-in in
     * flight takes it. One at a time: a newer one replaces one nobody took.
     */
    val webSignInReturns = MutableStateFlow<WebSignInReturn?>(null)

    override fun onCreate() {
        super.onCreate()
        host = KitHost(SecretStore(this), BuildConfig.VERSION_NAME)
        accounts = Accounts(PreferencesStore(this, "frameos.accounts"), host).apply { restore() }
    }
}
