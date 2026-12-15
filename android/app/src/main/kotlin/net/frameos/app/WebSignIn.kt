package net.frameos.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import androidx.activity.result.ActivityResultCaller
import androidx.activity.result.ActivityResultLauncher
import androidx.browser.auth.AuthTabIntent
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri
import net.frameos.kit.services.CloudWebSignIn
import okhttp3.HttpUrl

/** What the browser's sign-in tab came back with. */
sealed interface WebSignInReturn {
    /** The cloud's way back, its code or its error in the query. */
    data class Came(val callback: String) : WebSignInReturn

    /** Closed before the end. */
    data object Closed : WebSignInReturn

    data class Failed(val message: String) : WebSignInReturn
}

/**
 * The cloud's web sign-in in the browser's Auth Tab (Chrome 137 and later; a
 * Custom Tab elsewhere), back through the cloud's App Link: Android hands
 * that only to this app, once the cloud names it (cloud/docs/auth.md). A
 * development build can come back through `frameos://` instead, for a cloud
 * no App Link names; a release cannot (docs/android-app.md "Signing in").
 */
object WebSignIn {
    /** How a sign-in on [cloud] comes back to this build; null when it cannot. */
    fun link(cloud: HttpUrl, debug: Boolean = BuildConfig.DEBUG): Boolean? = when {
        cloud.isHttps && cloud.host == BuildConfig.APP_LINK_HOST && cloud.port == 443 -> true
        debug -> false
        else -> null
    }

    fun register(caller: ActivityResultCaller, returns: (WebSignInReturn) -> Unit): ActivityResultLauncher<Intent> =
        AuthTabIntent.registerActivityResultLauncher(caller) { result ->
            returns(
                when (result.resultCode) {
                    AuthTabIntent.RESULT_OK -> WebSignInReturn.Came(result.resultUri.toString())
                    AuthTabIntent.RESULT_VERIFICATION_FAILED, AuthTabIntent.RESULT_VERIFICATION_TIMED_OUT ->
                        WebSignInReturn.Failed(
                            "Android could not confirm that this app may sign in to ${BuildConfig.APP_LINK_HOST}. " +
                                "Sign in with your password.",
                        )
                    else -> WebSignInReturn.Closed
                },
            )
        }

    /** False when no browser on the phone opens it. */
    fun open(launcher: ActivityResultLauncher<Intent>, request: CloudWebSignIn): Boolean {
        val callback = request.callback.toUri()
        return try {
            val tab = AuthTabIntent.Builder().build()
            if (request.link) {
                tab.launch(launcher, request.url.toString().toUri(), callback.host!!, callback.path!!)
            } else {
                tab.launch(launcher, request.url.toString().toUri(), CloudWebSignIn.CALLBACK_SCHEME)
            }
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }

    /** The way back, when a Custom Tab hands it to the app as a link rather than a result. */
    fun returned(intent: Intent?): WebSignInReturn? {
        val data = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.data ?: return null
        val back = (data.scheme == "https" && data.host == BuildConfig.APP_LINK_HOST && data.path == CloudWebSignIn.LINK_PATH) ||
            (data.scheme == CloudWebSignIn.CALLBACK_SCHEME && data.host == "sign-in")
        return if (back) WebSignInReturn.Came(data.toString()) else null
    }

    /** An ordinary page of the cloud's (making an account, a forgotten password), in a Custom Tab. */
    fun openPage(activity: Activity, url: HttpUrl) {
        try {
            CustomTabsIntent.Builder().build().launchUrl(activity, url.toString().toUri())
        } catch (_: ActivityNotFoundException) {
            // No browser: nothing to open it in.
        }
    }
}
