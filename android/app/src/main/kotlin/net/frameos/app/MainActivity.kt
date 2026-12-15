package net.frameos.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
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
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val signedIn = state.current != null && adding == null
            if (!signedIn) {
                SignIn(state, adding) { adding = it }
            } else {
                // Another account shown: its own tabs, from its frames.
                key(state.current?.id) { SignedIn(model, state) { adding = it } }
            }
            // Above the tab bar, where there is one under the pages.
            val bar = if (signedIn && maxWidth < RAIL_MIN_WIDTH) 80.dp else 0.dp
            SnackbarHost(notices, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 8.dp + bar))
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
        val tabs = rememberSaveable(saver = Tabs.saver) { Tabs() }
        val current = state.current ?: return
        val nav = remember(tabs) { Nav(tabs) }
        // Two accounts' frame 1 are two frames.
        val frameKey = { frameId: String -> "${current.id}/$frameId" }
        // A frame's model lives while a page of the frame is on a tab.
        val frameKeys = tabs.all.filterIsInstance<Screen.OfFrame>().map { frameKey(it.frameId) }.toSet()
        LaunchedEffect(frameKeys) { model.frameModels.keepOnly(frameKeys) }
        // The pages' own models are this account's: another one shown starts afresh.
        val pages = model.pageModels.owner(current.id)
        LaunchedEffect(current.id) { model.pageModels.keepOnly(setOf(current.id)) }
        // Back on another tab's first page is the frames, as on every Android app with tabs.
        BackHandler(enabled = tabs.shown != Tab.FRAMES && tabs.stack.size == 1) { tabs.select(Tab.FRAMES) }
        val holder = rememberSaveableStateHolder()
        TabBar(tabs) {
            // Each tab keeps what its pages hold (a scroll, a field) while another shows.
            holder.SaveableStateProvider(tabs.shown.wire) {
                key(tabs.shown) {
                    val tab = tabs.shown
                    val stack = tabs.stack
                    NavDisplay(
                        backStack = stack,
                        onBack = { if (stack.size > 1) stack.removeAt(stack.lastIndex) },
                        entryDecorators = listOf(
                            rememberSaveableStateHolderNavEntryDecorator(),
                            rememberViewModelStoreNavEntryDecorator(viewModelStoreOwner = pages),
                        ),
                        entryProvider = { screen ->
                            NavEntry(screen, contentKey = "${tab.wire}:${Screen.write(screen)}") {
                                val back = { nav.close(screen) }
                                when (screen) {
                                    is Screen.OfFrame -> {
                                        val page: FrameModel = viewModel(
                                            viewModelStoreOwner = model.frameModels.owner(frameKey(screen.frameId)), key = "frame",
                                        ) { FrameModel(screen.frameId, model) }
                                        FramePages(screen, model, page, current.kind, current.planeLabel, nav, back)
                                    }
                                    else -> AppPages(screen, model, app.accounts, state, nav, back, addAccount)
                                }
                            }
                        },
                    )
                }
            }
        }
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
