package net.frameos.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import net.frameos.kit.core.ApiError
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.Frame
import net.frameos.kit.models.FrameStates
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.models.PendingCommand
import net.frameos.kit.models.SceneIds
import net.frameos.kit.services.DeviceScenes
import net.frameos.kit.services.FrameOsService
import net.frameos.kit.services.activate
import net.frameos.kit.services.activeSceneId
import net.frameos.kit.services.cancelCommand
import net.frameos.kit.services.commands
import net.frameos.kit.services.confirmFrame
import net.frameos.kit.services.delete
import net.frameos.kit.services.deviceScenes
import net.frameos.kit.services.discardPreview
import net.frameos.kit.services.installPreview
import net.frameos.kit.services.installedScenes
import net.frameos.kit.services.rename
import net.frameos.kit.services.resolveDeviceScenes
import net.frameos.kit.services.states

/**
 * A frame's page (the SPA's frameLogic + scenesLogic + controlLogic, for what
 * a phone does): its scenes, which one shows, what waits for the frame, and
 * the frame-wide actions, which run in [app]'s scope so one goes on when the
 * page is left. The iOS app's FrameDetailModel.
 */
class FrameModel(val frameId: String, private val app: AppModel) : ViewModel() {
    var scenes by mutableStateOf<List<InstalledScene>>(emptyList())
        private set
    var scenesLoading by mutableStateOf(false)
        private set
    var scenesError by mutableStateOf<String?>(null)
        private set
    var states by mutableStateOf(FrameStates())
        private set
    var commands by mutableStateOf<List<PendingCommand>>(emptyList())
        private set

    /** Cloud: scenes the frame ran before it joined, waiting to be imported. */
    var deviceScenes by mutableStateOf<DeviceScenes?>(null)
        private set

    /** Moved to ask the frame for the picture it shows now. */
    var freshPictures by mutableIntStateOf(0)
        private set

    val frame: Frame? get() = app.frame(frameId)

    init {
        load()
    }

    fun load() {
        viewModelScope.launch { reload() }
    }

    suspend fun reload() {
        val service = app.service ?: return
        app.reloadFrame(frameId)
        val frame = frame ?: return
        coroutineScope {
            launch { loadScenes(service, frame) }
            launch { loadStates(service, frame) }
            launch { loadCommands(service, frame) }
            launch { app.loadReleases() }
            launch { deviceScenes = orNull { service.deviceScenes(frame) } }
        }
    }

    private suspend fun loadScenes(service: FrameOsService, frame: Frame) {
        scenesLoading = true
        try {
            scenes = service.installedScenes(frame)
            scenesError = null
        } catch (failure: ApiError) {
            scenesError = failure.message
        } finally {
            scenesLoading = false
        }
    }

    /** A backend's states may come from a cache it is refreshing: asked again a few times, as the SPA does. */
    private suspend fun loadStates(service: FrameOsService, frame: Frame) {
        for (attempt in 1..3) {
            val fresh = orNull { service.states(frame) } ?: break
            states = fresh
            val wait = fresh.retryAfter
            if (!fresh.refreshing || wait == null || attempt == 3) break
            delay(wait.coerceIn(1.0, 10.0).seconds)
        }
        if (states.activeSceneId == null) states = states.copy(activeSceneId = service.activeSceneId(frame))
    }

    private suspend fun loadCommands(service: FrameOsService, frame: Frame) {
        commands = orNull { service.commands(frame) } ?: emptyList()
    }

    /** Scenes shown on the list: no layouts, no built-ins. */
    val listedScenes: List<InstalledScene> get() = scenes.filter { !it.isLayout && !SceneIds.isBuiltIn(it.id) }

    fun isActive(scene: InstalledScene): Boolean = SceneIds.same(states.activeSceneId, scene.id)

    // region actions

    /** An action on the frame, then the frame and what waits for it as they are after. */
    fun run(title: String, action: suspend (FrameOsService, Frame) -> ActionOutcome): Job? {
        val service = app.service ?: return null
        val frame = frame ?: return null
        return app.launch(title, { action(service, frame) }) {
            app.reloadFrame(frameId)
            this.frame?.let { loadCommands(service, it) }
        }
    }

    fun activate(scene: InstalledScene): Job? {
        val service = app.service ?: return null
        val frame = frame ?: return null
        return app.launch("Activate", {
            service.activate(frame, scene.id).also { states = states.copy(activeSceneId = scene.id) }
        }) { loadCommands(service, frame) }
    }

    fun rename(name: String) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return
        run("Rename") { service, frame ->
            service.rename(frame, trimmed)
            ActionOutcome.done("Renamed.")
        }
    }

    /** Deleted: [gone] runs once it is (the page closes). */
    fun delete(gone: () -> Unit) {
        val service = app.service ?: return
        val frame = frame ?: return
        app.launch("Delete", {
            service.delete(frame)
            app.remove(frame.id)
            gone()
            ActionOutcome.done("Deleted ${frame.displayName}.")
        })
    }

    fun confirm() = runThenLoad("Confirm") { service, frame ->
        service.confirmFrame(frame)
        ActionOutcome.done("Confirmed. The frame is yours.")
    }

    fun resolveDeviceScenes(importThem: Boolean) =
        runThenLoad(if (importThem) "Import" else "Dismiss") { service, frame -> service.resolveDeviceScenes(frame, importThem) }

    fun installPreview() = runThenLoad("Install") { service, frame -> service.installPreview(frame) }

    fun discardPreview() = runThenLoad("Discard") { service, frame -> service.discardPreview(frame) }

    fun cancel(command: PendingCommand) {
        val service = app.service ?: return
        val frame = frame ?: return
        viewModelScope.launch {
            try {
                service.cancelCommand(frame, command)
                commands = commands.filterNot { it.id == command.id }
            } catch (failure: ApiError) {
                app.show("Could not cancel: ${failure.message}", Notice.Tone.FAILURE)
                loadCommands(service, frame)
            }
        }
    }

    /** The picture the frame shows now, asked of the frame itself. */
    fun freshPicture() {
        freshPictures += 1
        app.bumpImage(frameId)
    }

    private fun runThenLoad(title: String, action: suspend (FrameOsService, Frame) -> ActionOutcome): Job? {
        val service = app.service ?: return null
        val frame = frame ?: return null
        return app.launch(title, { action(service, frame) }) { reload() }
    }

    // endregion

    private inline fun <T> orNull(call: () -> T): T? = try {
        call()
    } catch (_: ApiError) {
        null
    }
}
