package net.frameos.app

import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string

/** Where the app is: one back stack of these, from the frames list up. */
sealed interface Screen {
    data object Frames : Screen

    data object AccountsPage : Screen

    /** A page about one frame: every one of them shares the frame's [FrameModel]. */
    sealed interface OfFrame : Screen {
        val frameId: String
    }

    data class FramePage(override val frameId: String) : OfFrame

    /** A scene on the frame: its form, Activate, its layout, Update, Remove (the iOS app's scene sheet). */
    data class ScenePage(override val frameId: String, val sceneId: String) : OfFrame

    data class LayoutPage(override val frameId: String, val layoutId: String) : OfFrame

    /** A layout's settings, saved on [sceneIds] (the scenes wearing it, or one of them). */
    data class LayoutSettingsPage(
        override val frameId: String,
        val layoutId: String,
        val sceneIds: List<String>,
        val heading: String?,
    ) : OfFrame

    /** A folder of the frame's files ("" the top). */
    data class FilesPage(override val frameId: String, val folder: String) : OfFrame

    /** One of the frame's files, shown. */
    data class FilePage(override val frameId: String, val path: String) : OfFrame

    /** A page of the frame's with nothing more to it than the frame. */
    data class FramePart(override val frameId: String, val part: Part) : OfFrame

    enum class Part(val wire: String) {
        SETTINGS("settings"),
        LAN_ACCESS("lan-access"),
        SCHEDULE("schedule"),
        BUTTONS("buttons"),
        VOICE("voice"),
        LOGS("logs"),
        METRICS("metrics"),
        LAYOUT_STARTERS("layout-starters"),
        ADD_SCENE("add-scene"),
    }

    companion object {
        internal fun write(screen: Screen): String = when (screen) {
            Frames -> jsonObject("page" to "frames")
            AccountsPage -> jsonObject("page" to "accounts")
            is FramePage -> jsonObject("page" to "frame", "frame" to screen.frameId)
            is ScenePage -> jsonObject("page" to "scene", "frame" to screen.frameId, "scene" to screen.sceneId)
            is LayoutPage -> jsonObject("page" to "layout", "frame" to screen.frameId, "layout" to screen.layoutId)
            is LayoutSettingsPage -> jsonObject(
                "page" to "layout-settings", "frame" to screen.frameId, "layout" to screen.layoutId,
                "scenes" to screen.sceneIds, "heading" to screen.heading,
            )
            is FilesPage -> jsonObject("page" to "files", "frame" to screen.frameId, "folder" to screen.folder)
            is FilePage -> jsonObject("page" to "file", "frame" to screen.frameId, "path" to screen.path)
            is FramePart -> jsonObject("page" to screen.part.wire, "frame" to screen.frameId)
        }.encode()

        internal fun read(text: String): Screen? {
            val saved = JsonValue.parseOrNull(text) ?: return null
            val page = saved["page"].string ?: return null
            if (page == "frames") return Frames
            if (page == "accounts") return AccountsPage
            val frame = saved["frame"].string ?: return null
            return when (page) {
                "frame" -> FramePage(frame)
                "scene" -> ScenePage(frame, saved["scene"].string ?: return null)
                "layout" -> LayoutPage(frame, saved["layout"].string ?: return null)
                "layout-settings" -> LayoutSettingsPage(
                    frame, saved["layout"].string ?: return null, saved["scenes"].items.mapNotNull { it.string }, saved["heading"].string,
                )
                "files" -> FilesPage(frame, saved["folder"].string.orEmpty())
                "file" -> FilePage(frame, saved["path"].string ?: return null)
                else -> Part.entries.firstOrNull { it.wire == page }?.let { FramePart(frame, it) }
            }
        }

        /** The back stack as text: it outlives a turn of the phone and Android ending the app in the back. */
        val stackSaver = listSaver<SnapshotStateList<Screen>, String>(
            save = { stack -> stack.map(::write) },
            restore = { saved -> mutableStateListOf<Screen>().apply { addAll(saved.mapNotNull(::read).ifEmpty { listOf(Frames) }) } },
        )
    }
}

/**
 * View models kept by key, and let go of together. The app's model keeps two
 * sets: each frame's [FrameModel], shared by every page about that frame
 * (its scenes, layouts, settings, files) and let go with the last of them;
 * and each account's pages' own models, let go when another account shows.
 * A turn of the phone keeps both.
 *
 * The pages' models are an account's because Navigation 3 keeps a page's
 * models until the page is closed, and showing another account closes none:
 * it starts that account's pages afresh. Kept in one store, another
 * account's frame 1 opened the models of the first one's.
 */
class ModelStores {
    private val owners = HashMap<String, ViewModelStoreOwner>()

    /** The owner of [key]'s models: one object while it is kept, so what remembers it keeps it. */
    fun owner(key: String): ViewModelStoreOwner = owners.getOrPut(key) {
        val store = ViewModelStore()
        object : ViewModelStoreOwner {
            override val viewModelStore = store
        }
    }

    /** Lets go of the models of every key but [keys]. */
    fun keepOnly(keys: Set<String>) {
        for (key in owners.keys - keys) owners.remove(key)?.viewModelStore?.clear()
    }
}

/** The moves between pages, on the stack they move. */
class Nav(private val stack: SnapshotStateList<Screen>) {
    fun open(screen: Screen) {
        stack.add(screen)
    }

    /** Takes [screen] off, wherever it is: a page that closes itself after an action may no longer be on top. */
    fun close(screen: Screen) {
        val at = stack.lastIndexOf(screen)
        if (at > 0) stack.removeAt(at)
    }

    /** Back to the frame's page, every page opened from it closed. */
    fun backToFrame(frameId: String) {
        val at = stack.lastIndexOf(Screen.FramePage(frameId))
        if (at < 0) return
        while (stack.lastIndex > at) stack.removeAt(stack.lastIndex)
    }

    /** Every page of a frame closed: it is gone. */
    fun closeFrame(frameId: String) {
        stack.removeAll { it is Screen.OfFrame && it.frameId == frameId }
        if (stack.isEmpty()) stack.add(Screen.Frames)
    }
}
