package net.frameos.app

import androidx.lifecycle.SavedStateHandle
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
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
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.LogLine
import net.frameos.kit.services.Accounts
import net.frameos.kit.services.AuthService
import net.frameos.kit.services.CloudStep
import net.frameos.kit.services.DeviceLinkRequest
import net.frameos.kit.services.LiveEvent
import net.frameos.kit.services.approveDeviceLink
import net.frameos.kit.services.createAlbum
import net.frameos.kit.services.delete

/** The app's shared state against a cloud of its own: the frames, what the socket says of them, and sudo mode. */
@OptIn(ExperimentalCoroutinesApi::class)
class AppModelTest {
    private val server = MockWebServer()
    private val models = TestModels()

    /** Answers by "METHOD /path", each one once, the last one again and again. */
    private val answers = ConcurrentHashMap<String, ConcurrentLinkedQueue<MockResponse>>()
    private val asked = ConcurrentLinkedQueue<String>()
    private val bodies = ConcurrentHashMap<String, ConcurrentLinkedQueue<String>>()
    private val host = KitHost(MemoryStore())
    private val accounts = Accounts(MemoryStore(), host)
    private val returns = MutableStateFlow<WebSignInReturn?>(null)

    @BeforeTest
    fun start() {
        Dispatchers.setMain(Dispatchers.Unconfined)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val key = "${request.method} ${request.url.encodedPath}"
                asked += key
                request.body?.utf8()?.let { bodies.getOrPut(key) { ConcurrentLinkedQueue() } += it }
                val queue = answers[key] ?: return MockResponse(code = 404, body = """{"error":"not_found"}""")
                return (if (queue.size > 1) queue.poll() else queue.peek())!!
            }
        }
        server.start()
        answer("POST /api/auth/login", "{}")
        answer("GET /api/account/security", """{"email":"me@example.com"}""")
    }

    @AfterTest
    fun stop() {
        // Their work stops before the main dispatcher goes: a request still out resumed on it.
        models.clear()
        server.close()
        Dispatchers.resetMain()
    }

    private fun answer(key: String, body: String, code: Int = 200) {
        answers.getOrPut(key) { ConcurrentLinkedQueue() } += MockResponse(code = code, body = body)
    }

    private fun signedIn(): AppModel = runBlocking {
        val done = AuthService(host).cloudSignIn(server.url("/"), "me@example.com", "pw") as CloudStep.Done
        accounts.add(done.signedIn)
        models.keep("app") { AppModel(accounts, host, SavedStateHandle(), returns, debugBuild = true) }
    }

    private fun eventually(what: String, condition: () -> Boolean) {
        val until = System.currentTimeMillis() + 10_000
        while (!condition()) {
            if (System.currentTimeMillis() > until) throw AssertionError("Never: $what (asked: $asked)")
            Thread.sleep(20)
        }
    }

    private fun json(text: String) = JsonValue.parseOrNull(text)!!.obj!!

    private val kitchen = """{"id":"f1","name":"Kitchen","status":"ready","width":800,"height":480}"""

    @Test
    fun `the frames, and what the socket says of them`() {
        answer("GET /api/frames", """{"frames":[$kitchen]}""")
        val model = signedIn()
        runBlocking { model.refreshFrames() }
        assertEquals(listOf("Kitchen"), model.frames.map { it.displayName })
        assertNull(model.framesError)

        // A backend often sends only the keys that changed: merged by id.
        model.apply(LiveEvent.UpdateFrame(json("""{"id":"f1","status":"rendering"}""")))
        assertEquals("rendering" to "Kitchen", model.frames.single().let { it.status to it.displayName })
        // A patch for a frame not on the list is no new frame unless it has a name.
        model.apply(LiveEvent.UpdateFrame(json("""{"id":"f2","status":"ready"}""")))
        assertEquals(1, model.frames.size)
        model.apply(LiveEvent.NewFrame(json("""{"id":"f2","name":"Hall"}""")))
        assertEquals(listOf("Kitchen", "Hall"), model.frames.map { it.displayName })

        model.apply(LiveEvent.NewLog(LogLine(json("""{"frame_id":"f1","line":"{\"event\":\"render:done\"}"}"""))))
        model.apply(LiveEvent.Rendered("f1"))
        assertEquals(2, model.imageVersions["f1"])
        model.apply(LiveEvent.DeleteFrame("f2"))
        assertEquals(listOf("Kitchen"), model.frames.map { it.displayName })
    }

    @Test
    fun `a list that does not come says so, and a sign-out does not`() {
        answer("GET /api/frames", """{"error":"database_unavailable"}""", 503)
        val model = signedIn()
        runBlocking { model.refreshFrames() }
        assertNotNull(model.framesError)
        assertFalse(model.framesLoading)
    }

    @Test
    fun `another account shows none of the first one's frames`() {
        answer("GET /api/frames", """{"frames":[$kitchen]}""")
        val model = signedIn()
        runBlocking { model.refreshFrames() }
        model.bumpImage("f1")
        answers.remove("GET /api/account/security")
        answer("GET /api/account/security", """{"email":"other@example.com"}""")
        val other = runBlocking { AuthService(host).cloudSignIn(server.url("/"), "other@example.com", "pw") as CloudStep.Done }
        accounts.add(other.signedIn)
        eventually("the frames are let go") { model.frames.isEmpty() }
        assertTrue(model.imageVersions.isEmpty())
    }

    /** The cloud's sudo mode: the action asks, the password answers, the action runs again. */
    @Test
    fun `confirming it is you runs the action again`() {
        answer("GET /api/frames", """{"frames":[$kitchen]}""")
        val reauth = """{"error":"reauth_required","reauth":{"methods":{"password":true,"code":false,"passkey":false,"sign_in":false}}}"""
        answer("DELETE /api/frames/f1", reauth, 403)
        answer("DELETE /api/frames/f1", """{"ok":true}""")
        val model = signedIn()
        runBlocking { model.refreshFrames() }
        val frame = model.frames.single()
        var deleted = 0
        runBlocking {
            model.perform("Delete") {
                model.service!!.delete(frame)
                deleted += 1
                ActionOutcome.done("Deleted.")
            }
        }
        val request = assertNotNull(model.reauth)
        assertTrue(request.acceptsPassword)
        assertFalse(request.acceptsCode)
        assertFalse(request.acceptsSignIn)
        assertEquals(0, deleted)

        // A wrong password says so and keeps the sheet (the cloud's 403, never a 401: that would sign out).
        answer("POST /api/auth/reauth", """{"error":"invalid_password"}""", 403)
        answer("POST /api/auth/reauth", "{}")
        model.confirmReauth("wrong")
        eventually("the refusal is shown") { model.reauthError != null }
        assertNotNull(model.reauth)

        model.confirmReauth("right")
        eventually("the action ran again") { deleted == 1 }
        eventually("the sheet closes") { model.reauth == null }
        eventually("the notice says it") { model.notice?.text == "Deleted." }
        assertEquals(2, asked.count { it == "DELETE /api/frames/f1" })
    }

    /** Linking a frame by its code: a form keeps its refusal to itself, and the approval is sudo mode's. */
    @Test
    fun `a form says its own refusal`() {
        answer("GET /api/frames", """{"frames":[$kitchen]}""")
        answer("POST /api/device/authorize", """{"error":"reauth_required","reauth":{"methods":{"password":true}}}""", 403)
        answer("POST /api/device/authorize", """{"error":"device_request_expired"}""", 409)
        answer("POST /api/device/authorize", "{}")
        answer("POST /api/auth/reauth", "{}")
        val model = signedIn()
        val waiting = DeviceLinkRequest("H7LU-JLWN", "uus2w", isFrame = true, isScopeChange = false, localOrigin = null, status = "pending")
        var refusal: String? = null
        var linked = 0
        fun link() = model.submit({ refusal = it }) {
            model.service!!.approveDeviceLink(waiting)
            linked += 1
        }
        link()
        eventually("it is asked who this is") { model.reauth != null }
        assertNull(refusal, "nothing is refused yet")
        model.confirmReauth("right")
        eventually("the form says what the second try was told") { refusal == "That code ran out. Ask the frame for a new one." }
        assertNull(model.notice, "said once, beside the field")
        link()
        eventually("linked") { linked == 1 }
        assertNull(model.reauth)
    }

    @Test
    fun `deleting the cloud account confirms it is you, then forgets it here`() {
        val reauth = """{"error":"reauth_required","reauth":{"methods":{"password":true,"code":false,"passkey":false,"sign_in":false}}}"""
        answer("POST /api/account/delete", reauth, 403)
        answer("POST /api/account/delete", """{"ok":true}""")
        answer("POST /api/auth/reauth", "{}")
        val model = signedIn()
        val account = accounts.states.value.current!!

        runBlocking { model.deleteAccount(account, null, "me@example.com").join() }
        assertNotNull(model.reauth, "no password: confirmed first")
        assertEquals(listOf(account), accounts.states.value.accounts, "nothing forgotten before the cloud said so")

        model.confirmReauth("pw")
        eventually("the account is forgotten") { accounts.states.value.accounts.isEmpty() }
        eventually("the notice says it") { model.notice?.text == "Your FrameOS Cloud account is deleted." }
        val sent = JsonValue.parse(server.takeRequestsTo("POST /api/account/delete").last())
        assertEquals("me@example.com", sent.obj!!["confirmEmail"]?.let { (it as JsonValue.Str).value })
    }

    @Test
    fun `a chat turn streams its reply, its tools and its conversation's id`() {
        answer(
            "POST /api/ai/chat",
            listOf(
                """{"type":"chat","chatId":"c9","turnId":"t1"}""",
                """{"type":"tool","name":"list_frames","label":"Looking at your frames","status":"running"}""",
                """{"type":"delta","text":"You have "}""",
                """{"type":"ping"}""",
                """{"type":"tool","name":"list_frames","label":"Looking at your frames","status":"done"}""",
                """{"type":"delta","text":"one frame."}""",
                """{"type":"done","reply":"You have one frame.","messageId":"42"}""",
            ).joinToString("\n"),
        )
        val model = signedIn()
        val chat = models.keep("chat") { ChatModel(model, null, null) }
        chat.draft = "How many frames?"
        chat.send()
        eventually("the turn ends") { !chat.running }
        assertEquals("c9", chat.chatId)
        assertEquals(listOf("user" to "How many frames?", "assistant" to "You have one frame."), chat.messages.map { it.role to it.content })
        assertEquals(listOf(ChatTool("Looking at your frames", "done")), chat.tools)
        assertNull(chat.error)
        assertEquals("", chat.draft)

        // Reported by the id the server stored it under, and said once it is.
        val reply = chat.messages.last()
        assertTrue(reply.reportable)
        answer("POST /api/ai/chats/c9/messages/42/report", """{"status":"reported"}""")
        chat.report(reply, "Wrong count")
        eventually("the report is taken") { "42" in chat.reported }
        assertEquals("Wrong count", JsonValue.parseOrNull(bodies.getValue("POST /api/ai/chats/c9/messages/42/report").peek()!!)!!["reason"].string)

        // A turn that fails says why, and leaves no empty reply.
        answer("POST /api/ai/chat", """{"type":"error","detail":"No OpenAI key."}""")
        answers.getValue("POST /api/ai/chat").poll()
        chat.draft = "Again"
        chat.send()
        eventually("the turn ends") { !chat.running }
        assertEquals("No OpenAI key.", chat.error)
        assertEquals("user" to "Again", chat.messages.last().let { it.role to it.content })
    }

    @Test
    fun `an album lists its albums and photos, and a new one is made in it`() {
        answer("GET /api/photos/status", """{"ready":true,"used_bytes":1000,"quota_bytes":1000000}""")
        answer(
            "GET /api/photos/files",
            """{"entries":[{"path":"Trips","name":"Trips","kind":"folder","files":3},{"path":"a.jpg","name":"a.jpg","kind":"file","size":10,"location":{"latitude":1}}]}""",
        )
        answer("POST /api/photos/folders", """{"entry":{"path":"Trips/2026","kind":"folder"}}""")
        val model = signedIn()
        val album = models.keep("album") { PhotoFolderModel(model, "") }
        eventually("the album is in") { album.entries.isNotEmpty() }
        assertEquals(listOf("Trips" to true, "a.jpg" to false), album.entries.map { it.name to it.isFolder })
        assertTrue(album.entries.last().hasLocation)
        assertEquals(1_000_000.0, album.status?.quotaBytes)

        val trips = models.keep("trips") { PhotoFolderModel(model, "Trips") }
        val target = trips.child("2026")
        trips.run("New album") {
            it.createAlbum(target)
            "Created 2026."
        }
        eventually("the notice says it") { model.notice?.text == "Created 2026." }
        assertEquals("Trips/2026", JsonValue.parse(server.takeRequestsTo("POST /api/photos/folders").last()).obj!!["path"]?.let { (it as JsonValue.Str).value })
    }

    /** The bodies of what the stand-in was asked at [key], in order. */
    private fun MockWebServer.takeRequestsTo(key: String): List<String> = bodies.getValue(key).toList()
}
