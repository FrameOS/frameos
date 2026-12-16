package net.frameos.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import java.util.UUID
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.string

/** Where the app is: a back stack of these on each tab. */
sealed interface Screen {
    /** The Frames tab: the account's frames. */
    data object Frames : Screen

    /** Add frame: what there is to add, then the page of the one picked. */
    data class AddFrame(val step: Step) : Screen {
        enum class Step(val wire: String) { CHOOSE("choose"), LINK("link"), ADOPT("adopt"), VIRTUAL("virtual") }
    }

    /** The Scenes tab: the store, installed on a frame picked at install time. */
    data object Store : Screen

    /** An album of the photo library ("" the top: the Photos tab). */
    data class Album(val path: String) : Screen

    /** One photo, large: [entry] is its listing, as JSON. */
    data class Photo(val entry: String) : Screen

    /** The AI tab: the conversations. */
    data object Chats : Screen

    /**
     * A conversation with the AI: [chatId] an earlier one, [frameId] the frame
     * it is about, [generating] opened as Generate scene. [token] tells two
     * new conversations apart.
     */
    data class Chat(
        val chatId: String?,
        val frameId: String? = null,
        val generating: Boolean = false,
        val token: String = UUID.randomUUID().toString(),
    ) : Screen

    /** The Settings tab: the accounts, this account, about. */
    data object Settings : Screen

    /** The account's API keys that scenes may be granted. */
    data object ServiceKeys : Screen

    /** Deleting the FrameOS Cloud account [accountId]. */
    data class DeleteAccount(val accountId: String) : Screen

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
            is AddFrame -> jsonObject("page" to "add-frame", "step" to screen.step.wire)
            Store -> jsonObject("page" to "store")
            is Album -> jsonObject("page" to "album", "path" to screen.path)
            is Photo -> jsonObject("page" to "photo", "entry" to screen.entry)
            Chats -> jsonObject("page" to "chats")
            is Chat -> jsonObject(
                "page" to "chat", "chat" to screen.chatId, "frame" to screen.frameId, "generating" to screen.generating,
                "token" to screen.token,
            )
            Settings -> jsonObject("page" to "app-settings")
            ServiceKeys -> jsonObject("page" to "service-keys")
            is DeleteAccount -> jsonObject("page" to "delete-account", "account" to screen.accountId)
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
            when (saved["page"].string ?: return null) {
                "frames" -> return Frames
                "add-frame" -> return AddFrame.Step.entries.firstOrNull { it.wire == saved["step"].string }?.let(::AddFrame)
                "store" -> return Store
                "album" -> return Album(saved["path"].string.orEmpty())
                "photo" -> return Photo(saved["entry"].string ?: return null)
                "chats" -> return Chats
                "chat" -> return Chat(
                    saved["chat"].string, saved["frame"].string, saved["generating"].bool == true,
                    saved["token"].string ?: UUID.randomUUID().toString(),
                )
                "app-settings" -> return Settings
                "service-keys" -> return ServiceKeys
                "delete-account" -> return DeleteAccount(saved["account"].string ?: return null)
            }
            val page = saved["page"].string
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
    }
}

/** The app's tabs (the iOS app's MainTabs), each with the page it starts on. */
enum class Tab(val wire: String, val title: String, val icon: Int, val root: Screen) {
    FRAMES("frames", "Frames", R.drawable.ic_image, Screen.Frames),
    SCENES("scenes", "Scenes", R.drawable.ic_grid, Screen.Store),
    PHOTOS("photos", "Photos", R.drawable.ic_photos, Screen.Album("")),
    AI("ai", "AI", R.drawable.ic_sparkles, Screen.Chats),
    SETTINGS("settings", "Settings", R.drawable.ic_settings, Screen.Settings),
}

/**
 * The tab showing and each tab's back stack: another tab shows where it was
 * left. Saved as text: it outlives a turn of the phone and Android ending
 * the app in the back.
 */
class Tabs(shown: Tab = Tab.FRAMES, saved: Map<Tab, List<Screen>> = emptyMap()) {
    var shown by mutableStateOf(shown)

    val stacks: Map<Tab, SnapshotStateList<Screen>> = Tab.entries.associateWith { tab ->
        mutableStateListOf<Screen>().apply { addAll(saved[tab].orEmpty().ifEmpty { listOf(tab.root) }) }
    }

    val stack: SnapshotStateList<Screen> get() = stacks.getValue(shown)

    /** Every page on every tab. */
    val all: List<Screen> get() = stacks.values.flatten()

    /** Another tab shows; the tab showing, pressed again, goes back to its first page. */
    fun select(tab: Tab) {
        if (tab != shown) {
            shown = tab
            return
        }
        val stack = stacks.getValue(tab)
        while (stack.size > 1) stack.removeAt(stack.lastIndex)
    }

    companion object {
        internal fun write(tabs: Tabs): String = jsonObject(
            "shown" to tabs.shown.wire,
            "stacks" to tabs.stacks.entries.associate { (tab, stack) -> tab.wire to stack.map(Screen::write) },
        ).encode()

        internal fun read(text: String): Tabs {
            val saved = JsonValue.parseOrNull(text)
            val shown = Tab.entries.firstOrNull { it.wire == saved["shown"].string } ?: Tab.FRAMES
            val stacks = saved["stacks"].obj.orEmpty().mapNotNull { (wire, stack) ->
                val tab = Tab.entries.firstOrNull { it.wire == wire } ?: return@mapNotNull null
                tab to stack.items.mapNotNull { it.string?.let(Screen::read) }
            }.toMap()
            return Tabs(shown, stacks)
        }

        val saver = Saver<Tabs, String>(save = { write(it) }, restore = { read(it) })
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

/** The moves between pages, on the tabs' stacks. */
class Nav(private val tabs: Tabs) {
    fun open(screen: Screen) {
        tabs.stack.add(screen)
    }

    fun show(tab: Tab) = tabs.select(tab)

    /**
     * Takes [screen] off, wherever it is: a page that closes itself after an
     * action may no longer be on top, or on the tab showing.
     */
    fun close(screen: Screen) {
        for (stack in tabs.stacks.values) {
            val at = stack.lastIndexOf(screen)
            if (at > 0) {
                stack.removeAt(at)
                return
            }
        }
    }

    /**
     * Add frame is done: its pages close and the new frame's opens in their
     * place. Nothing opens when they were left meanwhile (an adoption takes up
     * to a minute).
     */
    fun frameAdded(frameId: String) {
        for (stack in tabs.stacks.values) {
            if (stack.none { it is Screen.AddFrame }) continue
            stack.add(Screen.FramePage(frameId))
            stack.removeAll { it is Screen.AddFrame }
        }
    }

    /** Back to the frame's page, every page opened from it closed. */
    fun backToFrame(frameId: String) {
        for (stack in tabs.stacks.values) {
            val at = stack.lastIndexOf(Screen.FramePage(frameId))
            if (at < 0) continue
            while (stack.lastIndex > at) stack.removeAt(stack.lastIndex)
        }
    }

    /** Every page of a frame closed: it is gone. */
    fun closeFrame(frameId: String) {
        for ((tab, stack) in tabs.stacks) {
            stack.removeAll { it is Screen.OfFrame && it.frameId == frameId }
            if (stack.isEmpty()) stack.add(tab.root)
        }
    }
}
