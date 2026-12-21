package net.frameos.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch
import net.frameos.kit.contracts.BatteryMetric
import net.frameos.kit.contracts.BatteryModel
import net.frameos.kit.contracts.FrameReleases
import net.frameos.kit.contracts.FrameUpdate
import net.frameos.kit.core.Account
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame
import net.frameos.kit.services.Accounts
import net.frameos.kit.services.AuthService
import net.frameos.kit.services.CloudWebSignIn
import net.frameos.kit.services.FrameOsService
import net.frameos.kit.services.LiveEvent
import net.frameos.kit.services.frame
import net.frameos.kit.services.frames
import net.frameos.kit.services.liveUpdates
import net.frameos.kit.services.newestMetrics
import net.frameos.kit.services.releases
import net.frameos.kit.services.deleteCloudAccount
import net.frameos.kit.services.updateFirmware
import okhttp3.HttpUrl.Companion.toHttpUrl

/** A short message at the bottom of the screen after an action. */
data class Notice(val text: String, val tone: Tone, val id: Long = System.nanoTime()) {
    enum class Tone { INFO, SUCCESS, FAILURE }
}

/** The cloud asked for a recent sign-in (`403 reauth_required`); [retry] runs the action again after. */
class ReauthRequest(val error: ApiError, val retry: suspend () -> Unit) {
    private val methods: JsonValue? get() = error.body["reauth"]["methods"]

    val acceptsCode: Boolean get() = methods["code"].bool ?: true
    val acceptsPassword: Boolean get() = methods["password"].bool ?: true
    val acceptsPasskey: Boolean get() = methods["passkey"].bool ?: false

    /** No password and no second factor (a Google-only account): only a new sign-in proves it, through the web. */
    val acceptsSignIn: Boolean get() = methods["sign_in"].bool ?: false

    val typesSecret: Boolean get() = acceptsCode || acceptsPassword
}

/**
 * What the screens share, for the account shown: its frames, kept current by
 * the plane's live socket while the app is in front; what they can update to;
 * the notices; the cloud's "confirm it is you". The iOS app's AppModel; the
 * accounts themselves are the kit's [Accounts].
 *
 * Actions run here, in this model's scope, so one goes on when its page is
 * left.
 */
class AppModel(
    private val accounts: Accounts,
    host: KitHost,
    private val saved: SavedStateHandle,
    private val webReturns: MutableStateFlow<WebSignInReturn?>,
    private val debugBuild: Boolean = BuildConfig.DEBUG,
) : ViewModel() {
    private val auth = AuthService(host)

    var frames by mutableStateOf<List<Frame>>(emptyList())
        private set
    var framesLoading by mutableStateOf(false)
        private set
    var framesError by mutableStateOf<String?>(null)
        private set

    /** What the account's plane can update its frames to (null until it answered). */
    var releases by mutableStateOf<FrameReleases?>(null)
        private set
    private var releasesLoadedAt: Long? = null
    var updatingAll by mutableStateOf(false)
        private set

    /** "Update all" asked these already, for this version: they leave its count at once. */
    private val updatesAsked = mutableStateMapOf<String, String>()

    /** Moved when a frame's picture changes, by frame id. */
    val imageVersions = mutableStateMapOf<String, Int>()

    /**
     * A backend's frames carry no `last_metrics`: a handful of each one's
     * newest samples, asked once its status line shows (the SPA's
     * frameMetricsPreviewLogic `newestMetrics`) and followed on the socket.
     */
    private val newestMetrics = mutableStateMapOf<String, List<BatteryMetric>>()
    private val newestMetricsAskedAt = mutableMapOf<String, Long>()

    var notice by mutableStateOf<Notice?>(null)
    var reauth by mutableStateOf<ReauthRequest?>(null)
    var reauthError by mutableStateOf<String?>(null)
        private set

    val service: FrameOsService? get() = accounts.service

    /** Each frame's page model, shared by that frame's pages ([ModelStores]). */
    val frameModels = ModelStores()

    /** The shown account's pages' own models ([ModelStores]). */
    val pageModels = ModelStores()

    private val events = MutableSharedFlow<LiveEvent>(extraBufferCapacity = 256)

    /** What the plane's socket says, as it says it: the Logs and Metrics pages follow their frame's here. */
    val liveEvents: SharedFlow<LiveEvent> get() = events

    /** The account shown and its session ([Accounts.State.sessions]): a change of either starts the socket again. */
    private var shown: Pair<String, Int>? = null
    private var inFront = false
    private var live: Job? = null

    init {
        viewModelScope.launch {
            accounts.states.collect { state ->
                val key = state.current?.let { it.id to state.sessions }
                if (key == shown) return@collect
                val other = key?.first != shown?.first
                shown = key
                stopLive()
                if (other) forgetAccount()
                if (key != null && inFront) {
                    startLive()
                    if (other) viewModelScope.launch { refreshFrames() }
                }
            }
        }
        viewModelScope.launch {
            webReturns.collect { returned ->
                val request = pendingWebReauth() ?: return@collect
                val mine = returned !is WebSignInReturn.Came || request.answers(returned.callback)
                if (returned != null && mine && webReturns.compareAndSet(returned, null)) webReauthReturned(request, returned)
            }
        }
    }

    private fun forgetAccount() {
        frames = emptyList()
        framesError = null
        releases = null
        releasesLoadedAt = null
        updatesAsked.clear()
        imageVersions.clear()
        newestMetrics.clear()
        newestMetricsAskedAt.clear()
    }

    /** What the frame says of its battery: the row's `last_metrics` (the cloud's), else its newest reading. */
    fun batteryMetrics(frame: Frame): Map<String, JsonValue> =
        frame.lastMetrics.ifEmpty { BatteryModel.newestReading(newestMetrics[frame.id].orEmpty()).orEmpty() }

    /** Asks a backend for the frame's newest samples, at most every five minutes (the socket brings the rest). */
    suspend fun loadNewestMetrics(frame: Frame) {
        val service = service ?: return
        if (service.kind != PlaneKind.BACKEND || frame.lastMetrics.isNotEmpty()) return
        val asked = newestMetricsAskedAt[frame.id]
        val now = System.currentTimeMillis()
        if (asked != null && now - asked < 5 * 60_000) return
        newestMetricsAskedAt[frame.id] = now
        try {
            newestMetrics[frame.id] = service.newestMetrics(frame)
        } catch (_: ApiError) {
            newestMetricsAskedAt.remove(frame.id)
        }
    }

    // region in front

    /** The app came to the front: the socket, and the list as it is now. */
    fun resume() {
        inFront = true
        if (live != null || shown == null) return
        startLive()
        viewModelScope.launch { refreshFrames() }
    }

    /** To the back: no socket, no polling. */
    fun pause() {
        inFront = false
        stopLive()
    }

    private fun startLive() {
        val service = service ?: return
        live = viewModelScope.launch {
            var connected = false
            // The SPA polls the frame list every 15 s on the cloud; a socket
            // that is down (or a backend whose login cookie expired) falls back
            // to the same. With the socket up this costs one list a minute.
            launch {
                while (true) {
                    delay(if (connected) 60.seconds else 15.seconds)
                    refreshFrames()
                }
            }
            service.liveUpdates().collect { event ->
                when (event) {
                    LiveEvent.Connected -> {
                        connected = true
                        launch { refreshFrames() }
                    }
                    LiveEvent.Disconnected -> connected = false
                    else -> apply(event)
                }
            }
        }
    }

    private fun stopLive() {
        live?.cancel()
        live = null
    }

    /** One message of the socket, on the frames it is about. */
    internal fun apply(event: LiveEvent) {
        events.tryEmit(event)
        when (event) {
            is LiveEvent.UpdateFrame, is LiveEvent.NewFrame -> {
                val patch = if (event is LiveEvent.UpdateFrame) event.patch else (event as LiveEvent.NewFrame).frame
                val id = Frame(patch).id.ifEmpty { null } ?: return
                val index = frames.indexOfFirst { it.id == id }
                frames = when {
                    index >= 0 -> frames.toMutableList().also { it[index] = Frame(frames[index].raw + patch) }
                    "name" in patch -> frames + Frame(patch)
                    else -> frames
                }
            }
            is LiveEvent.DeleteFrame -> frames = frames.filterNot { it.id == event.id }
            is LiveEvent.NewLog -> if (event.line.event == "render:done") bumpImage(event.line.frameId)
            is LiveEvent.Rendered -> bumpImage(event.frameId)
            is LiveEvent.NewMetrics -> newestMetrics[event.frameId]?.let { kept ->
                newestMetrics[event.frameId] = (kept + event.sample.batteryMetric).takeLast(10)
            }
            LiveEvent.Connected, LiveEvent.Disconnected -> Unit
        }
    }

    fun bumpImage(frameId: String) {
        imageVersions[frameId] = (imageVersions[frameId] ?: 0) + 1
    }

    // endregion

    // region frames

    suspend fun refreshFrames() {
        val service = service ?: return
        val account = shown?.first
        framesLoading = true
        try {
            val list = service.frames()
            if (shown?.first != account) return
            frames = list
            framesError = null
        } catch (failure: ApiError) {
            if (!failure.isUnauthorized && shown?.first == account) framesError = failure.message
        } finally {
            framesLoading = false
        }
        // On its own: a plane with no way out takes long to say so.
        viewModelScope.launch { loadReleases() }
    }

    fun refresh() {
        viewModelScope.launch { refreshFrames() }
    }

    fun frame(id: String): Frame? = frames.firstOrNull { it.id == id }

    fun replace(frame: Frame) {
        val index = frames.indexOfFirst { it.id == frame.id }
        frames = if (index >= 0) frames.toMutableList().also { it[index] = frame } else frames + frame
    }

    fun remove(frameId: String) {
        frames = frames.filterNot { it.id == frameId }
    }

    suspend fun reloadFrame(id: String) {
        val service = service ?: return
        val fresh = try {
            service.frame(id)
        } catch (_: ApiError) {
            return
        }
        replace(fresh)
    }

    // endregion

    // region updates

    /**
     * What there is to update to, looked up once an hour: the answer belongs
     * to the plane, not to a frame. A failed lookup says nothing is waiting.
     */
    suspend fun loadReleases() {
        val service = service ?: return
        val account = shown?.first
        val at = releasesLoadedAt
        if (at != null && System.currentTimeMillis() - at < 3_600_000) return
        releasesLoadedAt = System.currentTimeMillis()
        val found = try {
            service.releases()
        } catch (_: ApiError) {
            null
        }
        if (shown?.first != account) return
        if (found != null) releases = found else releasesLoadedAt = null
    }

    /** The update waiting for a frame that can take it and has none on its way. */
    fun waitingUpdate(frame: Frame): FrameReleases.Offer? = if (FrameUpdate.inFlight(frame)) null else releases?.offer(frame)

    val framesNeedingUpdate: List<Frame>
        get() {
            val releases = releases ?: return emptyList()
            return releases.needing(frames).filter { updatesAsked[it.id] == null || updatesAsked[it.id] != releases.target }
        }

    /** The web's "Update all" (fleetUpdateLogic): one frame after another with a pause between, one run at a time. */
    fun updateAll() {
        if (updatingAll) return
        val service = service ?: return
        val releases = releases ?: return
        val account = shown?.first
        updatingAll = true
        viewModelScope.launch {
            try {
                var asked = 0
                val refused = mutableListOf<String>()
                for (frame in framesNeedingUpdate) {
                    if (asked + refused.size > 0) delay(1_500)
                    if (shown?.first != account) return@launch
                    releases.target?.let { updatesAsked[frame.id] = it }
                    try {
                        val outcome = service.updateFirmware(frame)
                        if (outcome.kind == ActionOutcome.Kind.FAILED) refused += "${frame.displayName}: ${outcome.message}" else asked += 1
                    } catch (failure: ApiError) {
                        refused += "${frame.displayName}: ${failure.message}"
                    }
                    if (shown?.first != account) return@launch
                    reloadFrame(frame.id)
                }
                notice = if (refused.isEmpty()) {
                    Notice("Asked $asked ${if (asked == 1) "frame" else "frames"} to update.", Notice.Tone.SUCCESS)
                } else {
                    Notice(refused.joinToString("\n"), Notice.Tone.FAILURE)
                }
            } finally {
                updatingAll = false
            }
        }
    }

    // endregion

    // region actions

    /** Run an action, show what came of it, and handle the cloud's sudo mode. */
    suspend fun perform(title: String, action: suspend () -> ActionOutcome) {
        try {
            val outcome = action()
            notice = if (outcome.kind == ActionOutcome.Kind.FAILED) {
                Notice("$title: ${outcome.message}", Notice.Tone.FAILURE)
            } else {
                Notice(outcome.message, Notice.Tone.SUCCESS)
            }
        } catch (failure: ApiError) {
            if (failure.needsReauth) {
                reauthError = null
                reauth = ReauthRequest(failure) { perform(title, action) }
            } else {
                notice = Notice("$title: ${failure.message}", Notice.Tone.FAILURE)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            // Whatever else an action meets is said, never a crash of the app.
            notice = Notice("$title: ${failure.message ?: failure.javaClass.simpleName}", Notice.Tone.FAILURE)
        }
    }

    /** [perform] in this model's scope: it goes on when its page is left, then [after]. A button waits on the job. */
    fun launch(title: String, action: suspend () -> ActionOutcome, after: suspend () -> Unit = {}): Job =
        viewModelScope.launch {
            perform(title, action)
            after()
        }

    /**
     * An action whose success needs no word (a switch flipped), in this
     * model's scope so leaving the page does not stop it: only a failure is
     * said, and the cloud's "Confirm it is you" asked as for any action.
     */
    fun quietly(failure: String, action: suspend () -> Unit): Job =
        submit({ notice = Notice("$failure: $it", Notice.Tone.FAILURE) }, action)

    /**
     * [quietly] for a form that says its own refusal, beside its fields:
     * [refused] gets the words.
     */
    fun submit(refused: (String) -> Unit, action: suspend () -> Unit): Job = viewModelScope.launch {
        try {
            action()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: ApiError) {
            if (error.needsReauth) {
                reauthError = null
                reauth = ReauthRequest(error) { submit(refused, action).join() }
            } else {
                refused(error.message)
            }
        } catch (error: Exception) {
            refused(error.message ?: error.javaClass.simpleName)
        }
    }

    /** Work that outlives the page that started it (a chat's turn): it runs to its end, or until its job is cancelled. */
    fun background(work: suspend () -> Unit): Job = viewModelScope.launch { work() }

    /**
     * Deletes the FrameOS Cloud [account] on the cloud, with its password or,
     * for one without, a fresh check of who it is (the cloud's "Confirm it is
     * you"), then forgets it here. The service is read when the action runs:
     * after confirming on the web it runs again, and the session it had before
     * was ended.
     */
    fun deleteAccount(account: Account, password: String?, confirmEmail: String): Job = launch("Delete account", {
        val service = service
        if (service == null || service.account.id != account.id) {
            throw ApiError(0, "Signed in to another account now. Nothing was deleted.")
        }
        service.deleteCloudAccount(password, confirmEmail)
        accounts.deleted(account)
        ActionOutcome.done("Your FrameOS Cloud account is deleted.")
    })

    fun show(text: String, tone: Notice.Tone = Notice.Tone.INFO) {
        notice = Notice(text, tone)
    }

    // endregion

    // region confirming it is you (the cloud's sudo mode)

    /** With the code of the second factor, or the password: null when it took, else why not. */
    fun confirmReauth(secret: String) {
        val request = reauth ?: return
        val client = service?.client ?: return
        viewModelScope.launch {
            val code = if (request.acceptsCode) secret.trim() else null
            try {
                auth.cloudReauth(client, password = if (code == null) secret else null, code = code)
                reauth = null
                request.retry()
            } catch (failure: ApiError) {
                reauthError = failure.message
            }
        }
    }

    fun cancelReauth() {
        reauth = null
        reauthError = null
    }

    /** Through the web (Google, a passkey): a fresh session replaces the app's. Null when this build cannot. */
    fun startWebReauth(): CloudWebSignIn? {
        val account = accounts.states.value.current ?: return null
        val request = reauth ?: return null
        val link = WebSignIn.link(account.baseUrl, debugBuild) ?: return null
        reauthError = null
        webReturns.value = null
        return CloudWebSignIn(
            account.baseUrl, if (request.acceptsSignIn) CloudWebSignIn.Provider.GOOGLE else null, reauth = true, link = link,
        ).also {
            saved[REAUTH_URL] = account.baseUrl.toString()
            saved[REAUTH_ACCOUNT] = account.id
            saved[REAUTH_LINK] = link
            saved[REAUTH_VERIFIER] = it.verifier
            saved[REAUTH_STATE] = it.state
        }
    }

    fun noBrowser() {
        forgetWebReauth()
        reauthError = "No browser on this phone opens the sign-in page."
    }

    private fun pendingWebReauth(): CloudWebSignIn? {
        val url = saved.get<String>(REAUTH_URL)?.toHttpUrl() ?: return null
        return CloudWebSignIn(
            url, reauth = true, link = saved[REAUTH_LINK] ?: true,
            verifier = saved[REAUTH_VERIFIER] ?: return null, state = saved[REAUTH_STATE] ?: return null,
        )
    }

    private fun forgetWebReauth() {
        for (key in listOf(REAUTH_URL, REAUTH_ACCOUNT, REAUTH_LINK, REAUTH_VERIFIER, REAUTH_STATE)) saved.remove<Any>(key)
    }

    private fun webReauthReturned(request: CloudWebSignIn, returned: WebSignInReturn) {
        val accountId = saved.get<String>(REAUTH_ACCOUNT)
        when (returned) {
            WebSignInReturn.Closed -> Unit
            is WebSignInReturn.Failed -> {
                forgetWebReauth()
                reauthError = returned.message
            }
            is WebSignInReturn.Came -> {
                forgetWebReauth()
                val account = accounts.states.value.accounts.firstOrNull { it.id == accountId } ?: return
                viewModelScope.launch {
                    try {
                        accounts.adopt(auth.cloudFinishWebSignIn(request, returned.callback, expecting = account))
                        val waiting = reauth
                        reauth = null
                        // Android may have ended the app while the browser showed: the action is gone with it.
                        if (waiting != null) waiting.retry() else show("Confirmed. Try again.", Notice.Tone.SUCCESS)
                    } catch (failure: ApiError) {
                        if (failure.code != "cancelled") reauthError = failure.message
                    }
                }
            }
        }
    }

    // endregion

    override fun onCleared() {
        frameModels.keepOnly(emptySet())
        pageModels.keepOnly(emptySet())
    }

    private companion object {
        const val REAUTH_URL = "reauth.url"
        const val REAUTH_ACCOUNT = "reauth.account"
        const val REAUTH_LINK = "reauth.link"
        const val REAUTH_VERIFIER = "reauth.verifier"
        const val REAUTH_STATE = "reauth.state"
    }
}
