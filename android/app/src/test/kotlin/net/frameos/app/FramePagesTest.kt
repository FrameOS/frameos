package net.frameos.app

import androidx.lifecycle.SavedStateHandle
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.MemoryStore
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.LogLine
import net.frameos.kit.services.Accounts
import net.frameos.kit.services.AuthService
import net.frameos.kit.services.LiveEvent

/**
 * The pages about one frame against a backend of its own that keeps what it
 * is sent: a scene's Activate with its values, the layouts, Remove, the files
 * and the live log.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class FramePagesTest {
    private val server = MockWebServer()
    private val models = TestModels()
    private val asked = ConcurrentLinkedQueue<String>()
    private val bodies = ConcurrentHashMap<String, String>()
    private val authorizations = ConcurrentHashMap<String, String>()
    private val host = KitHost(MemoryStore())
    private val accounts = Accounts(MemoryStore(), host)

    /** The frame as the backend holds it: a save changes it. */
    @Volatile
    private var frame: JsonValue = JsonValue.parse(
        """{"id":1,"name":"Kitchen","status":"ready","active_scene_id":"clock","last_successful_deploy_at":"2026-12-01T10:00:00Z",
        "scenes":[
            {"id":"clock","name":"Clock","fields":[{"name":"format","label":"Format","type":"select","options":["12h","24h"],"access":"public","value":"24h"}]},
            {"id":"photos","name":"Photos"},
            {"id":"desk","name":"Desk","settings":{"isLayout":true},"fields":[{"name":"color","type":"color","access":"public"}]}
        ]}""",
    )
    private var assets = """{"assets":[
        {"path":"/srv/assets/photos","size":0,"is_dir":true},
        {"path":"/srv/assets/notes.txt","size":12,"is_dir":false}
    ]}"""

    @BeforeTest
    fun start() {
        Dispatchers.setMain(Dispatchers.Unconfined)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val key = "${request.method} ${request.url.encodedPath}"
                asked += key
                request.body?.utf8()?.let { bodies[key] = it }
                authorizations[key] = request.headers["Authorization"] ?: "none"
                val answer = when (key) {
                    "POST /api/login" -> """{"access_token":"jwt"}"""
                    "GET /api/projects" -> """{"projects":[{"id":1}]}"""
                    "POST /api/user/api_tokens" -> """{"token":"fb_api_t","api_token":{"id":3}}"""
                    "GET /api/user" -> """{"email":"owner@example.com"}"""
                    "GET /api/projects/1/frames" -> """{"frames":[${frame.encode()}]}"""
                    "GET /api/projects/1/frames/1" -> """{"frame":${frame.encode()}}"""
                    "POST /api/projects/1/frames/1" -> {
                        val sent = JsonValue.parse(request.body!!.utf8())
                        frame = JsonValue.Obj(frame.obj.orEmpty() + sent.obj.orEmpty())
                        """{"ok":true}"""
                    }
                    "GET /api/projects/1/frames/1/states" -> """{"sceneId":"clock","states":{"clock":{"format":"24h"}}}"""
                    "GET /api/projects/1/frames/1/commands" -> """{"commands":[]}"""
                    "POST /api/projects/1/frames/1/event/setCurrentScene" -> """{"ok":true}"""
                    "POST /api/projects/1/frames/1/fast_deploy" -> """{"ok":true}"""
                    "GET /api/projects/1/frames/1/assets" -> assets
                    "POST /api/projects/1/frames/1/assets/mkdir" -> {
                        assets = assets.replace("]}", """,{"path":"/srv/assets/fonts","size":0,"is_dir":true}]}""")
                        """{"ok":true}"""
                    }
                    "GET /cover.png" -> "png"
                    "GET /api/projects/1/frames/1/logs" -> """{"logs":[{"id":1,"frame_id":"1","timestamp":"2026-12-15T10:00:00Z","type":"webhook","line":"{\"event\":\"render:done\"}"}]}"""
                    else -> return MockResponse(code = 404, body = """{"detail":"Not Found"}""")
                }
                return MockResponse(body = answer)
            }
        }
        server.start()
    }

    @AfterTest
    fun stop() {
        models.clear()
        server.close()
        Dispatchers.resetMain()
    }

    private fun eventually(what: String, condition: () -> Boolean) {
        val until = System.currentTimeMillis() + 10_000
        while (!condition()) {
            if (System.currentTimeMillis() > until) throw AssertionError("Never: $what (asked: $asked)")
            Thread.sleep(20)
        }
    }

    private fun signedIn(): AppModel {
        runBlocking { accounts.add(AuthService(host).backendSignIn(server.url("/"), "owner@example.com", "pw")) }
        val app = models.keep("app") { AppModel(accounts, host, SavedStateHandle(), MutableStateFlow(null), debugBuild = true) }
        runBlocking { app.refreshFrames() }
        return app
    }

    private fun savedScenes(): List<JsonValue> = JsonValue.parse(bodies.getValue("POST /api/projects/1/frames/1"))["scenes"].items

    private fun savedScene(id: String): JsonValue = savedScenes().single { it["id"].string == id }

    @Test
    fun `a scene's values go with Activate, and Apply sends only what changed`() {
        val app = signedIn()
        val page = models.keep("page") { FrameModel("1", app) }
        eventually("the page is in") { page.scenesLoaded && page.states.activeSceneId != null }
        val clock = page.scene("clock")!!
        assertEquals(mapOf("format" to JsonValue.Str("24h")), page.values(clock))

        runBlocking { page.activate(clock, mapOf("format" to JsonValue.Str("12h")))?.join() }
        val sent = JsonValue.parse(bodies.getValue("POST /api/projects/1/frames/1/event/setCurrentScene"))
        assertEquals("clock", sent["sceneId"].string)
        assertEquals("12h", sent["state"]["format"].string)
        // Shown at once, before the frame says so.
        assertEquals(JsonValue.Str("12h"), page.values(clock)["format"])
    }

    @Test
    fun `a layout goes on every scene, its settings on one, and off one again`() {
        val app = signedIn()
        val page = models.keep("page") { FrameModel("1", app) }
        eventually("the page is in") { page.scenesLoaded }
        assertEquals(listOf("Desk"), page.layouts.map { it.name })
        assertEquals("", page.commonLayoutId, "no scene wears one yet")

        runBlocking { page.setLayoutForEveryScene("desk")?.join() }
        assertEquals("desk", savedScene("clock")["layout"]["sceneId"].string)
        assertEquals("desk", savedScene("photos")["layout"]["sceneId"].string)
        assertNull(savedScene("desk")["layout"], "a layout wears none")
        assertTrue("POST /api/projects/1/frames/1/fast_deploy" in asked, "saved and deployed")
        eventually("the list is read again") { page.commonLayoutId == "desk" }
        val desk = page.layouts.single()
        assertEquals(listOf("Clock", "Photos"), page.scenesWearing(desk).map { it.name })

        runBlocking { page.saveLayoutSettings(desk, listOf(page.scene("clock")!!), mapOf("color" to JsonValue.Str("#ff0000")))?.join() }
        assertEquals("#ff0000", savedScene("clock")["layout"]["state"]["color"].string)
        assertNull(savedScene("photos")["layout"]["state"], "only the scene the settings were for")

        runBlocking { page.setLayout(page.scene("photos")!!, "")?.join() }
        assertNull(savedScene("photos")["layout"])
        eventually("the scenes differ") { page.commonLayoutId == null }
        // Picking the layout a scene wears already changes nothing.
        assertNull(page.setLayout(page.scene("clock")!!, "desk"))
    }

    @Test
    fun `a removed scene leaves the list, and Start on boot marks one scene alone`() {
        val app = signedIn()
        val page = models.keep("page") { FrameModel("1", app) }
        eventually("the page is in") { page.scenesLoaded }

        runBlocking { page.startOnBoot(page.scene("photos")!!)?.join() }
        assertEquals(listOf("photos"), savedScenes().filter { it["default"] == JsonValue.Bool(true) }.map { it["id"].string })

        runBlocking { page.remove(page.scene("photos")!!)?.join() }
        assertEquals(listOf("clock", "desk"), savedScenes().map { it["id"].string })
        eventually("the list is read again") { page.scene("photos") == null }
        assertEquals(listOf("Clock"), page.listedScenes.map { it.name })
    }

    @Test
    fun `the files of a folder, folders first, and a new one`() {
        val app = signedIn()
        val files = models.keep("files") { FilesModel(app, "1", "") }
        eventually("the listing is in") { files.entries.isNotEmpty() }
        assertEquals(listOf("photos" to true, "notes.txt" to false), files.entries.map { it.name to it.isDir })

        files.makeFolder("fonts")
        eventually("the new folder is listed") { files.entries.any { it.name == "fonts" } }
        assertEquals("path=fonts", bodies.getValue("POST /api/projects/1/frames/1/assets/mkdir"))
        assertEquals("photos/sunset.jpg", models.keep("photos") { FilesModel(app, "1", "photos") }.path("sunset.jpg"))
    }

    @Test
    fun `the log follows the socket for its own frame alone`() {
        val app = signedIn()
        val logs = models.keep("logs") { LogsModel(app, "1") }
        eventually("the log is in") { logs.lines.size == 1 }

        fun line(id: Int, frameId: String) = LogLine(
            jsonObject("id" to id, "frame_id" to frameId, "timestamp" to "2026-12-15T10:00:0${id}Z", "type" to "webhook", "line" to "line $id").entries,
        )
        app.apply(LiveEvent.NewLog(line(2, "1")))
        app.apply(LiveEvent.NewLog(line(3, "2")))
        app.apply(LiveEvent.NewLog(line(2, "1")))
        eventually("the new line is in") { logs.lines.size == 2 }
        Thread.sleep(100)
        assertEquals(listOf(1, 2), logs.lines.map { it.id }, "another frame's line and a repeat are not")
    }

    @Test
    fun `a cover from the plane carries the account's key, one from anywhere else nothing`() {
        val app = signedIn()
        val client = app.service!!.client
        val elsewhere = MockWebServer()
        val seen = ConcurrentHashMap<String, String>()
        elsewhere.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seen[request.url.encodedPath] = request.headers["Authorization"] ?: "none"
                return MockResponse(body = "jpg")
            }
        }
        elsewhere.start()
        try {
            assertEquals("png", runBlocking { catalogImage(client, server.url("/cover.png").toString()) }.decodeToString())
            assertEquals("Bearer fb_api_t", authorizations["GET /cover.png"])
            assertEquals("png", runBlocking { catalogImage(client, "/cover.png") }.decodeToString())
            // The same host on another port is another origin.
            assertEquals("jpg", runBlocking { catalogImage(client, elsewhere.url("/cover.jpg").toString()) }.decodeToString())
            assertEquals("none", seen["/cover.jpg"])
        } finally {
            elsewhere.close()
        }
    }

    @Test
    fun `the tabs' back stacks are written and read again whole`() {
        val screens = listOf(
            Screen.Frames, Screen.Store, Screen.Album(""), Screen.Album("Trips/2026"),
            Screen.Photo("""{"path":"Trips/a.jpg","kind":"file"}"""), Screen.Chats, Screen.Chat(null), Screen.Chat("c1", "1", generating = true),
            Screen.Settings, Screen.ServiceKeys, Screen.DeleteAccount("acc"),
            Screen.FramePage("1"), Screen.ScenePage("1", "uploaded/clock"),
            Screen.LayoutPage("1", "desk"), Screen.LayoutSettingsPage("1", "desk", listOf("a", "b"), "For every scene wearing it"),
            Screen.LayoutSettingsPage("1", "desk", listOf("a"), null), Screen.FilesPage("1", ""), Screen.FilesPage("1", "photos/2026"),
            Screen.FilePage("1", "notes: one.txt"),
        ) + Screen.Part.entries.map { Screen.FramePart("frame:1", it) } + Screen.AddFrame.Step.entries.map(Screen::AddFrame)
        for (screen in screens) assertEquals(screen, Screen.read(Screen.write(screen)))
        assertNull(Screen.read("frame:1"), "what an older app wrote is no screen")
        assertNull(Screen.read("""{"page":"accounts"}"""), "a page the app no longer has")

        val tabs = Tabs()
        tabs.stacks.getValue(Tab.FRAMES).addAll(listOf(Screen.FramePage("1"), Screen.ScenePage("1", "clock")))
        tabs.select(Tab.PHOTOS)
        tabs.stack.add(Screen.Album("Trips"))
        val again = Tabs.read(Tabs.write(tabs))
        assertEquals(Tab.PHOTOS, again.shown)
        assertEquals(Tab.entries.map { tabs.stacks.getValue(it).toList() }, Tab.entries.map { again.stacks.getValue(it).toList() })

        // The tab showing, pressed again, goes back to its first page; another keeps where it was.
        again.select(Tab.PHOTOS)
        assertEquals(listOf<Screen>(Screen.Album("")), again.stack.toList())
        again.select(Tab.FRAMES)
        assertEquals(3, again.stack.size)
        // Every tab starts on its own page, even from nothing.
        assertEquals(Tab.entries.map { listOf(it.root) }, Tab.entries.map { Tabs.read("not json").stacks.getValue(it).toList() })
    }

    @Test
    fun `an added frame opens in place of the pages that added it`() {
        val tabs = Tabs()
        val nav = Nav(tabs)
        nav.open(Screen.AddFrame(Screen.AddFrame.Step.CHOOSE))
        nav.open(Screen.AddFrame(Screen.AddFrame.Step.ADOPT))
        // The adoption goes on behind another tab.
        nav.show(Tab.PHOTOS)
        nav.frameAdded("7")
        assertEquals(listOf(Screen.Frames, Screen.FramePage("7")), tabs.stacks.getValue(Tab.FRAMES).toList())
        assertEquals(1, tabs.stack.size)
        // Left meanwhile: the frame is in the list, and nothing opens.
        nav.frameAdded("8")
        assertEquals(listOf(Screen.Frames, Screen.FramePage("7")), tabs.stacks.getValue(Tab.FRAMES).toList())
    }
}
