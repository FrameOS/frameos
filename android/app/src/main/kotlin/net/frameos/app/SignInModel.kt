package net.frameos.app

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.ServerAddress
import net.frameos.kit.core.Account
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.LocalNetwork
import net.frameos.kit.services.Accounts
import net.frameos.kit.services.AuthService
import net.frameos.kit.services.CloudStep
import net.frameos.kit.services.CloudWebSignIn
import net.frameos.kit.services.SignedIn
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * The sign-in screen's state: FrameOS Cloud first (email, password, then a
 * code when the account has a second factor; or the cloud's web sign-in), a
 * self-hosted backend below. The iOS app's SignInModel, word for word.
 *
 * A web sign-in in flight is kept in [saved]: Android may end the app while
 * the browser shows, and the verifier is what spends the code that comes back.
 */
class SignInModel(
    host: KitHost,
    private val accounts: Accounts,
    private val saved: SavedStateHandle,
    private val webReturns: MutableStateFlow<WebSignInReturn?>,
    private val debugBuild: Boolean = BuildConfig.DEBUG,
) : ViewModel() {
    enum class Step { CLOUD, CLOUD_CODE, BACKEND }

    private val auth = AuthService(host)

    var step by mutableStateOf(Step.CLOUD)
        private set
    var email by mutableStateOf("")
    /** A secure field's own state: never a String the field keeps, never shown back. */
    val password = TextFieldState()
    var code by mutableStateOf("")
    var cloudAddress by mutableStateOf(Account.defaultCloudUrl.toString().trimEnd('/'))
    var showCloudAddress by mutableStateOf(false)
        private set
    var backendAddress by mutableStateOf("")
        private set
    var backendNeedsSignUp by mutableStateOf(false)
        private set
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set

    /** An account was signed in to and kept: the screen's work is done. */
    var signedIn by mutableStateOf(false)
        private set

    private var pending: CloudStep.SecondFactor? = null
    private var backendCheck: Job? = null

    init {
        viewModelScope.launch {
            webReturns.collect { returned ->
                // Taken by the screen whose web sign-in it answers, and by it alone
                // (a confirmation of the cloud's sudo mode waits for one too: AppModel).
                val request = pendingWebSignIn() ?: return@collect
                val mine = returned !is WebSignInReturn.Came || request.answers(returned.callback)
                if (returned != null && mine && webReturns.compareAndSet(returned, null)) webSignInReturned(returned)
            }
        }
    }

    val cloudUrl: HttpUrl?
        get() {
            val text = cloudAddress.trim()
            if (text.isEmpty()) return Account.defaultCloudUrl
            return (if ("://" in text) text else "https://$text").toHttpUrlOrNull()
        }

    /** Whether the web's sign-in (Google, Apple, passkeys) can come back to this build from this cloud. */
    val webSignInOffered: Boolean get() = cloudUrl?.let { WebSignIn.link(it, debugBuild) } != null

    /**
     * What the backend fields say under the address when it is plain http to
     * somewhere that is not the local network: the password typed below, and
     * the API token the app keeps, would cross it unencrypted. A note, not a
     * refusal: how the address is read is the shared rule (ServerAddress).
     */
    val backendAddressWarning: String?
        get() {
            val url = ServerAddress.backendBaseUrl(backendAddress) ?: return null
            if (!LocalNetwork.sendsInClearBeyondIt(url)) return null
            return "This address is plain http outside your local network: your password and the app's token are sent " +
                "unencrypted. If the backend has https, start the address with https://."
        }

    val canSubmit: Boolean
        get() = when (step) {
            Step.CLOUD -> email.isNotEmpty() && password.text.isNotEmpty() && cloudUrl != null
            Step.CLOUD_CODE -> code.trim().length >= 6
            Step.BACKEND -> email.isNotEmpty() && password.text.length >= (if (backendNeedsSignUp) 8 else 1) &&
                ServerAddress.backendBaseUrl(backendAddress) != null
        }

    val submitTitle: String
        get() = when (step) {
            Step.CLOUD -> "Sign in"
            Step.CLOUD_CODE -> "Verify"
            Step.BACKEND -> if (backendNeedsSignUp) "Create account" else "Sign in"
        }

    fun submit() {
        if (!canSubmit || busy) return
        run {
            when (step) {
                Step.CLOUD -> when (val next = auth.cloudSignIn(cloudUrl!!, email, password.text.toString())) {
                    is CloudStep.Done -> finish(next.signedIn)
                    is CloudStep.SecondFactor -> {
                        pending = next
                        step = Step.CLOUD_CODE
                    }
                }
                Step.CLOUD_CODE -> {
                    val waiting = pending
                    if (waiting == null) step = Step.CLOUD else finish(auth.cloudSecondFactor(waiting, code))
                }
                Step.BACKEND -> {
                    val url = ServerAddress.backendBaseUrl(backendAddress) ?: return@run
                    finish(auth.backendSignIn(url, email, password.text.toString(), signUp = backendNeedsSignUp))
                }
            }
        }
    }

    fun changeBackendAddress(address: String) {
        backendAddress = address
        backendNeedsSignUp = false
        // A backend with no account yet offers to create the first one: asked
        // once the address stops changing.
        backendCheck?.cancel()
        backendCheck = viewModelScope.launch {
            delay(700)
            val url = ServerAddress.backendBaseUrl(address) ?: return@launch
            try {
                backendNeedsSignUp = !auth.backendHasFirstUser(url)
            } catch (_: ApiError) {
                // Not there (yet): the sign-in says why.
            }
        }
    }

    fun toggleCloudAddress() {
        showCloudAddress = !showCloudAddress
        if (!showCloudAddress) cloudAddress = Account.defaultCloudUrl.toString().trimEnd('/')
    }

    /** After a sign-in: the next one starts from the first step, with nothing typed in. */
    fun reset() {
        signedIn = false
        step = Step.CLOUD
        email = ""
        code = ""
        error = null
    }

    fun useBackend() {
        step = Step.BACKEND
        error = null
    }

    fun useCloud() {
        step = Step.CLOUD
        error = null
        code = ""
        pending = null
    }

    // region the web's sign-in

    /**
     * The request to open in the browser's sign-in tab, kept until it comes
     * back; null when this cloud cannot send it back to this build.
     */
    fun startWebSignIn(provider: CloudWebSignIn.Provider?): CloudWebSignIn? {
        val url = cloudUrl ?: return null
        val link = WebSignIn.link(url, debugBuild) ?: return null
        error = null
        // What an older request left untaken is no answer to this one.
        webReturns.value = null
        return CloudWebSignIn(url, provider, link = link).also { request ->
            saved[WEB_URL] = url.toString()
            saved[WEB_LINK] = link
            saved[WEB_VERIFIER] = request.verifier
            saved[WEB_STATE] = request.state
        }
    }

    fun noBrowser() {
        forgetWebSignIn()
        error = "No browser on this phone opens the sign-in page. Sign in with your password."
    }

    private fun webSignInReturned(returned: WebSignInReturn) {
        val request = pendingWebSignIn() ?: return
        when (returned) {
            // The tab's own close, or a Custom Tab that hands the way back
            // over as a link (Came), before or after it: the request stays.
            WebSignInReturn.Closed -> Unit
            is WebSignInReturn.Failed -> {
                forgetWebSignIn()
                error = returned.message
            }
            is WebSignInReturn.Came -> {
                forgetWebSignIn()
                run {
                    try {
                        finish(auth.cloudFinishWebSignIn(request, returned.callback))
                    } catch (cancelled: ApiError) {
                        if (cancelled.code != "cancelled") throw cancelled
                    }
                }
            }
        }
    }

    private fun pendingWebSignIn(): CloudWebSignIn? {
        val url = saved.get<String>(WEB_URL)?.toHttpUrl() ?: return null
        return CloudWebSignIn(
            url, link = saved[WEB_LINK] ?: true, verifier = saved[WEB_VERIFIER] ?: return null, state = saved[WEB_STATE] ?: return null,
        )
    }

    private fun forgetWebSignIn() {
        for (key in listOf(WEB_URL, WEB_LINK, WEB_VERIFIER, WEB_STATE)) saved.remove<Any>(key)
    }

    // endregion

    private fun run(work: suspend () -> Unit) {
        busy = true
        error = null
        viewModelScope.launch {
            try {
                work()
            } catch (failure: ApiError) {
                if (failure.code == "sign_in_expired") {
                    step = Step.CLOUD
                    code = ""
                    pending = null
                }
                error = failure.message
            } finally {
                busy = false
            }
        }
    }

    private fun finish(signedIn: SignedIn) {
        password.clearText()
        code = ""
        pending = null
        accounts.add(signedIn)
        this.signedIn = true
    }

    private companion object {
        const val WEB_URL = "web.url"
        const val WEB_LINK = "web.link"
        const val WEB_VERIFIER = "web.verifier"
        const val WEB_STATE = "web.state"
    }
}
