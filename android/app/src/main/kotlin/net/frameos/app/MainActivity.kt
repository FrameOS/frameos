package net.frameos.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.navigation3.rememberViewModelStoreNavEntryDecorator
import androidx.navigation3.runtime.NavEntry
import androidx.navigation3.runtime.rememberSaveableStateHolderNavEntryDecorator
import androidx.navigation3.ui.NavDisplay
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.services.Accounts

/** Where the app is: the frames, a frame's page, the accounts. */
sealed interface Screen {
    data object Frames : Screen

    data class FramePage(val frameId: String) : Screen

    data object AccountsPage : Screen

    companion object {
        private fun write(screen: Screen) = when (screen) {
            Frames -> "frames"
            AccountsPage -> "accounts"
            is FramePage -> "frame:${screen.frameId}"
        }

        private fun read(text: String): Screen? = when {
            text == "frames" -> Frames
            text == "accounts" -> AccountsPage
            text.startsWith("frame:") -> FramePage(text.removePrefix("frame:"))
            else -> null
        }

        /** The back stack as text: it outlives a turn of the phone and Android ending the app in the back. */
        val stackSaver = listSaver<SnapshotStateList<Screen>, String>(
            save = { stack -> stack.map(::write) },
            restore = { saved -> mutableStateListOf<Screen>().apply { addAll(saved.mapNotNull(::read).ifEmpty { listOf(Frames) }) } },
        )
    }
}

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
        val model: AppModel = viewModel(key = "app") {
            AppModel(app.accounts, app.host, createSavedStateHandle(), app.webSignInReturns)
        }
        // The socket and the polling only while the app is in front.
        LifecycleStartEffect(model) {
            model.resume()
            onStopOrDispose { model.pause() }
        }
        // "Add account": the sign-in screen over the signed-in app, by plane.
        var adding by rememberSaveable { mutableStateOf<PlaneKind?>(null) }
        val notices = remember { SnackbarHostState() }
        Box(Modifier.fillMaxSize()) {
            if (state.current == null || adding != null) {
                SignIn(state, adding) { adding = it }
            } else {
                // Another account shown: its own stack, from its frames.
                key(state.current?.id) { SignedIn(model, state) { adding = it } }
            }
            SnackbarHost(notices, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 8.dp))
        }
        Notices(model, notices)
        model.reauth?.let { request -> ReauthSheet(model, request) { WebSignIn.open(webSignIn, it) } }
        // Another account's sign-in ran out: said once.
        LaunchedEffect(state.signedOut) {
            val gone = state.signedOut ?: return@LaunchedEffect
            if (state.current == null) return@LaunchedEffect // the sign-in screen says it
            app.accounts.clearSignedOut()
            model.show("Signed out of ${gone.planeLabel}. Sign in again.", Notice.Tone.FAILURE)
        }
    }

    @Composable
    private fun SignIn(state: Accounts.State, adding: PlaneKind?, setAdding: (PlaneKind?) -> Unit) {
        val model: SignInModel = viewModel(key = "sign-in-${adding?.wire}") {
            SignInModel(app.host, app.accounts, createSavedStateHandle(), app.webSignInReturns).apply {
                if (adding == PlaneKind.BACKEND) useBackend()
            }
        }
        // Signed in: the screen starts afresh next time, and an added account is shown.
        LaunchedEffect(model.signedIn) {
            if (!model.signedIn) return@LaunchedEffect
            model.reset()
            setAdding(null)
        }
        if (adding != null) BackHandler { setAdding(null) }
        SignInScreen(
            model = model,
            openWebSignIn = { WebSignIn.open(webSignIn, it) },
            openPage = { WebSignIn.openPage(this, it) },
            signedOut = state.signedOut.takeIf { adding == null },
            onClose = if (adding != null) ({ setAdding(null) }) else null,
        )
    }

    @Composable
    private fun SignedIn(model: AppModel, state: Accounts.State, addAccount: (PlaneKind) -> Unit) {
        val stack = rememberSaveable(saver = Screen.stackSaver) { mutableStateListOf<Screen>(Screen.Frames) }
        val current = state.current ?: return
        NavDisplay(
            backStack = stack,
            onBack = { if (stack.size > 1) stack.removeAt(stack.lastIndex) },
            entryDecorators = listOf(rememberSaveableStateHolderNavEntryDecorator(), rememberViewModelStoreNavEntryDecorator()),
            entryProvider = { screen ->
                NavEntry(screen) {
                    when (screen) {
                        Screen.Frames -> FramesScreen(
                            model, app.accounts, state,
                            openFrame = { stack.add(Screen.FramePage(it)) },
                            openAccounts = { stack.add(Screen.AccountsPage) },
                            addAccount = addAccount,
                        )
                        is Screen.FramePage -> {
                            val page: FrameModel = viewModel { FrameModel(screen.frameId, model) }
                            FrameScreen(
                                model, page, current.kind, current.planeLabel,
                                back = { stack.remove(screen) },
                                gone = { stack.remove(screen) },
                            )
                        }
                        Screen.AccountsPage -> AccountsScreen(app.accounts, state, back = { stack.remove(screen) }, addAccount = addAccount)
                    }
                }
            },
        )
    }

    /** What an action came to, at the bottom of the screen, felt as well as seen. */
    @Composable
    private fun Notices(model: AppModel, host: SnackbarHostState) {
        val haptics = LocalHapticFeedback.current
        LaunchedEffect(model.notice) {
            val notice = model.notice ?: return@LaunchedEffect
            when (notice.tone) {
                Notice.Tone.SUCCESS -> haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                Notice.Tone.FAILURE -> haptics.performHapticFeedback(HapticFeedbackType.Reject)
                Notice.Tone.INFO -> Unit
            }
            host.showSnackbar(notice.text, withDismissAction = notice.tone == Notice.Tone.FAILURE)
            if (model.notice?.id == notice.id) model.notice = null
        }
    }
}
