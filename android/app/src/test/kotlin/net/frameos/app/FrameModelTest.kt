package net.frameos.app

import androidx.lifecycle.SavedStateHandle
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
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
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.MemoryStore
import net.frameos.kit.services.Accounts
import net.frameos.kit.services.AuthService

/** A frame's page against a backend of its own: the scenes it lists, which one shows, Activate, Cancel. */
@OptIn(ExperimentalCoroutinesApi::class)
class FrameModelTest {
    private val server = MockWebServer()
    private val models = TestModels()
    private val answers = ConcurrentHashMap<String, String>()
    private val asked = ConcurrentLinkedQueue<String>()
    private val host = KitHost(MemoryStore())
    private val accounts = Accounts(MemoryStore(), host)

    @BeforeTest
    fun start() {
        Dispatchers.setMain(Dispatchers.Unconfined)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val key = "${request.method} ${request.url.encodedPath}"
                asked += key
                return answers[key]?.let { MockResponse(body = it) } ?: MockResponse(code = 404, body = """{"detail":"Not Found"}""")
            }
        }
        server.start()
        answers["POST /api/login"] = """{"access_token":"jwt"}"""
        answers["GET /api/projects"] = """{"projects":[{"id":1}]}"""
        answers["POST /api/user/api_tokens"] = """{"token":"fb_api_t","api_token":{"id":3}}"""
        answers["GET /api/user"] = """{"email":"owner@example.com"}"""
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

    @Test
    fun `the page lists the frame's scenes and switches between them`() {
        val frame = """{"id":1,"name":"Kitchen","status":"ready","active_scene_id":"clock","scenes":[
            {"id":"clock","name":"Clock","default":true},
            {"id":"photos","name":"Photos"},
            {"id":"desk","name":"Desk","settings":{"isLayout":true}},
            {"id":"system/sceneSwitcher","name":"Scenes"}
        ]}"""
        answers["GET /api/projects/1/frames"] = """{"frames":[$frame]}"""
        answers["GET /api/projects/1/frames/1"] = """{"frame":$frame}"""
        answers["GET /api/projects/1/frames/1/states"] = """{"sceneId":"clock","states":{"clock":{"format":"24h"}}}"""
        answers["GET /api/projects/1/frames/1/commands"] = """{"commands":[{"id":"c1","type":"render","status":"pending"}]}"""
        answers["POST /api/projects/1/frames/1/event/setCurrentScene"] = """{"ok":true}"""
        answers["DELETE /api/projects/1/frames/1/commands/c1"] = """{"ok":true}"""

        runBlocking { accounts.add(AuthService(host).backendSignIn(server.url("/"), "owner@example.com", "pw")) }
        val app = models.keep("app") { AppModel(accounts, host, SavedStateHandle(), MutableStateFlow(null), debugBuild = true) }
        runBlocking { app.refreshFrames() }
        val page = models.keep("page") { FrameModel("1", app) }
        eventually("the page is in") { page.scenes.isNotEmpty() && page.commands.isNotEmpty() && page.states.activeSceneId != null }

        // No layouts, no built-in scenes on the list.
        assertEquals(listOf("Clock", "Photos"), page.listedScenes.map { it.name })
        val (clock, photos) = page.listedScenes
        assertTrue(page.isActive(clock))
        assertFalse(page.isActive(photos))
        assertEquals("render", page.commands.single().type)

        runBlocking { page.activate(photos)?.join() }
        assertTrue(page.isActive(photos), "notice: ${app.notice}")
        assertTrue("POST /api/projects/1/frames/1/event/setCurrentScene" in asked)

        page.cancel(page.commands.single())
        eventually("the command is gone") { page.commands.isEmpty() }
    }
}
