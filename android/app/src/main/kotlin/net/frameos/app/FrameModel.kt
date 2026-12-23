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
import net.frameos.kit.contracts.LayoutGroup
import net.frameos.kit.contracts.LayoutStarter
import net.frameos.kit.contracts.SceneLayouts
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.string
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
import net.frameos.kit.services.addLayouts
import net.frameos.kit.services.cancelCommand
import net.frameos.kit.services.commands
import net.frameos.kit.services.confirmFrame
import net.frameos.kit.services.delete
import net.frameos.kit.services.deviceScenes
import net.frameos.kit.services.discardPreview
import net.frameos.kit.services.grantSettings
import net.frameos.kit.services.installPreview
import net.frameos.kit.services.installedScenes
import net.frameos.kit.services.removeScene
import net.frameos.kit.services.rename
import net.frameos.kit.services.resolveDeviceScenes
import net.frameos.kit.services.setBootScene
import net.frameos.kit.services.setSceneLayouts
import net.frameos.kit.services.states
import net.frameos.kit.services.updateScene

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

    /** The list came, or failed to: until then a page of one of its scenes waits for it. */
    var scenesLoaded by mutableStateOf(false)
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
        val frame = frame ?: run {
            // No such frame (any more): nothing to wait for.
            scenesLoaded = true
            return
        }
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
            scenesLoaded = true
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

    /** A scene on the list now: a page keeps its id and reads the scene again after every reload. */
    fun scene(id: String): InstalledScene? = scenes.firstOrNull { it.id == id }

    /** The values of [scene]'s fields as the frame last reported them. */
    fun values(scene: InstalledScene): Map<String, JsonValue> = states.states[SceneIds.publicId(scene.id)].orEmpty()

    // region layouts (docs/scene-layouts.md)

    /** The frame's layouts: never on the scene list, listed under Layouts. */
    val layouts: List<InstalledScene> get() = scenes.filter { it.isLayout }

    /** The layout pickers' choices: the desktops, then the full screen layouts. */
    val layoutGroups: List<LayoutGroup<InstalledScene>> get() = SceneLayouts.groups(layouts) { SceneLayouts.isDesktop(it.scene) }

    private val layoutIds: Set<String> get() = layouts.map { it.id }.toSet()

    /** What every scene wears: "" none, null while they differ. */
    val commonLayoutId: String? get() = SceneLayouts.commonId(listedScenes.map { it.scene }, layoutIds)

    /** The layout a scene wears (`{sceneId, state?}`), by what the frame has. */
    fun wornLayout(scene: InstalledScene): JsonValue? = SceneLayouts.current(scene.scene, layoutIds)

    fun wornLayoutId(scene: InstalledScene): String = wornLayout(scene)["sceneId"].string.orEmpty()

    fun scenesWearing(layout: InstalledScene): List<InstalledScene> = listedScenes.filter { wornLayoutId(it) == layout.id }

    /** One layout ("" for none) on every scene; a scene already wearing it keeps its settings. */
    fun setLayoutForEveryScene(layoutId: String): Job? = saveLayouts(
        buildMap {
            for (scene in listedScenes) {
                val worn = wornLayout(scene)
                if (layoutId.isEmpty()) {
                    if (worn != null || scene.scene["layout"] != null) put(scene.id, JsonValue.Null)
                } else if (worn["sceneId"].string != layoutId) {
                    put(scene.id, SceneLayouts.ref(layoutId))
                }
            }
        },
    )

    /** One scene's layout ("" for none); its settings stay while it is the same one. */
    fun setLayout(scene: InstalledScene, layoutId: String): Job? {
        if (wornLayoutId(scene) == layoutId) return null
        return saveLayouts(mapOf(scene.id to if (layoutId.isEmpty()) JsonValue.Null else SceneLayouts.ref(layoutId)))
    }

    /** A layout's settings for these scenes (`layout.state` on each install). */
    fun saveLayoutSettings(layout: InstalledScene, scenes: List<InstalledScene>, state: Map<String, JsonValue>): Job? =
        saveLayouts(scenes.associate { it.id to SceneLayouts.ref(layout.id, state) })

    /** Starters as new layouts; [default], one of them or null, goes on every scene. */
    fun addLayouts(starters: List<LayoutStarter>, default: LayoutStarter?): Job? {
        val installed = scenes
        return runThenLoad(if (starters.size == 1) "Add layout" else "Add layouts") { service, frame ->
            service.addLayouts(frame, starters, installed, default)
        }
    }

    private fun saveLayouts(changes: Map<String, JsonValue>): Job? {
        if (changes.isEmpty()) return null
        val installed = scenes
        // Shown at once; the reload after brings what the plane kept.
        scenes = scenes.map { scene ->
            val change = changes[scene.id] ?: return@map scene
            scene.copy(scene = SceneLayouts.with(scene.scene, change))
        }
        return runThenLoad("Layout") { service, frame -> service.setSceneLayouts(frame, installed, changes) }
    }

    // endregion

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

    /** Shows [scene], with [state] over its fields' values (Apply, when it shows already). */
    fun activate(scene: InstalledScene, state: Map<String, JsonValue> = emptyMap()): Job? {
        val service = app.service ?: return null
        val frame = frame ?: return null
        return app.launch("Activate", {
            service.activate(frame, scene.id, state).also {
                val id = SceneIds.publicId(scene.id)
                val values = if (state.isEmpty()) states.states else states.states + (id to states.states[id].orEmpty() + state)
                states = states.copy(activeSceneId = scene.id, states = values)
            }
        }) { loadCommands(service, frame) }
    }

    fun remove(scene: InstalledScene): Job? = runThenLoad("Remove") { service, frame -> service.removeScene(frame, scene) }

    /** Cloud: the store scene's newest version, the scene's settings kept. */
    fun update(scene: InstalledScene): Job? {
        val storeId = scene.storeSceneId ?: return null
        return runThenLoad("Update") { service, frame -> service.updateScene(frame, storeId) }
    }

    /** Cloud: the account's API keys the scene asks for. */
    fun grant(scene: InstalledScene): Job? {
        val storeId = scene.storeSceneId ?: return null
        return runThenLoad("Grant API keys") { service, frame ->
            service.grantSettings(frame, storeId, scene.declaredSettingsGroups)
            ActionOutcome.queued("Granted. The scene gets the keys with its next push.")
        }
    }

    /** Backend: the scene the frame starts with. */
    fun startOnBoot(scene: InstalledScene): Job? = runThenLoad("Start on boot") { service, frame -> service.setBootScene(frame, scene.id) }

    fun rename(name: String): Job? {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return null
        return run("Rename") { service, frame ->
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
