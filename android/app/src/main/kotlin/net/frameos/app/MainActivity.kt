package net.frameos.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewmodel.compose.viewModel
import net.frameos.kit.core.PlaneKind

class MainActivity : ComponentActivity() {
    private lateinit var webSignIn: ActivityResultLauncher<Intent>
    private val app get() = application as FrameOsApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Registered before the activity starts, as an activity result has to be.
        webSignIn = WebSignIn.register(this) { app.webSignInReturns.value = it }
        if (savedInstanceState == null) handOver(intent)
        enableEdgeToEdge()
        setContent {
            FrameOsTheme { Root() }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handOver(intent)
    }

    /** The web sign-in's way back, when it comes as a link and not as the tab's result. */
    private fun handOver(intent: Intent?) {
        WebSignIn.returned(intent)?.let { app.webSignInReturns.value = it }
    }

    @Composable
    private fun Root() {
        val state by app.accounts.states.collectAsStateWithLifecycle()
        // "Add account": the sign-in screen over the signed-in app, by plane.
        var adding by rememberSaveable { mutableStateOf<PlaneKind?>(null) }
        val signingIn = state.current == null || adding != null
        if (!signingIn) {
            HomeScreen(app.accounts, state) { adding = it }
            return
        }
        val model: SignInModel = viewModel(key = "sign-in-${adding?.wire}") {
            SignInModel(app.host, app.accounts, createSavedStateHandle(), app.webSignInReturns).apply {
                if (adding == PlaneKind.BACKEND) useBackend()
            }
        }
        // Signed in: the screen starts afresh next time, and an added account is shown.
        LaunchedEffect(model.signedIn) {
            if (!model.signedIn) return@LaunchedEffect
            model.reset()
            adding = null
        }
        if (adding != null) BackHandler { adding = null }
        SignInScreen(
            model = model,
            openWebSignIn = { WebSignIn.open(webSignIn, it) },
            openPage = { WebSignIn.openPage(this, it) },
            signedOut = state.signedOut.takeIf { adding == null },
            onClose = if (adding != null) ({ adding = null }) else null,
        )
    }
}
