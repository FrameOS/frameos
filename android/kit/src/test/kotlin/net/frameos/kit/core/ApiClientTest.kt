package net.frameos.kit.core

import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.net.UnknownServiceException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import net.frameos.kit.clientOf
import net.frameos.kit.contracts.UpgradeStops
import net.frameos.kit.services.liveUpdates
import net.frameos.kit.services.LiveEvent
import net.frameos.kit.services.FrameOsService
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/** The transport against a server of its own: what goes out, what is kept, what an answer becomes. */
class ApiClientTest {
    private val server = MockWebServer()
    private val store = MemoryStore()

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    private fun client(kind: PlaneKind = PlaneKind.CLOUD, credentials: AccountCredentials = AccountCredentials()) =
        clientOf(kind, server.url("/").toString(), credentials = credentials, host = KitHost(store, "2026.12.3"))

    private fun answer(body: String = "", code: Int = 200, vararg headers: Pair<String, String>) = server.enqueue(
        MockResponse.Builder().code(code).body(body).apply { headers.forEach { (name, value) -> addHeader(name, value) } }.build(),
    )

    @Test
    fun `a session cookie is kept, sent back and taken back`() = runBlocking {
        val client = client()
        answer("{}", 200, "Set-Cookie" to "session=one; Path=/; HttpOnly", "Set-Cookie" to "frameos_signin_pending=x; Path=/")
        client.get("/api/frames")
        assertEquals("FrameOS-Android/2026.12.3", server.takeRequest().headers["User-Agent"])
        // The session goes to the store, a sign-in's helper stays in memory.
        assertEquals(listOf("session"), AccountCredentials.load(store, client.account.id)?.cookies?.map { it.name })

        answer("{}")
        client.get("/api/frames")
        assertEquals(setOf("session=one", "frameos_signin_pending=x"), server.takeRequest().headers["Cookie"]?.split("; ")?.toSet())

        // After a relaunch, from the store.
        val again = ApiClient(client.account, AccountCredentials.load(store, client.account.id)!!, client.host)
        answer("{}", 200, "Set-Cookie" to "session=; Path=/; Max-Age=0")
        again.get("/api/frames")
        assertEquals("session=one", server.takeRequest().headers["Cookie"])
        assertEquals(emptyList(), AccountCredentials.load(store, client.account.id)?.cookies)
    }

    @Test
    fun `two accounts share no cookie`() = runBlocking {
        answer("{}", 200, "Set-Cookie" to "session=one; Path=/")
        client().get("/api/frames")
        server.takeRequest()
        answer("{}")
        client().get("/api/frames")
        assertNull(server.takeRequest().headers["Cookie"])
    }

    /** A plane that redirects elsewhere does not take the credentials along. */
    @Test
    fun `a redirect to another host carries no credentials`() = runBlocking {
        val elsewhere = MockWebServer().apply { start() }
        elsewhere.enqueue(MockResponse(body = "{}"))
        answer("", 302, "Location" to elsewhere.url("/x").toString().replace("127.0.0.1", "localhost"))
        client(PlaneKind.BACKEND, AccountCredentials(bearer = "fb_api_x")).get("/api/frames")
        assertEquals("Bearer fb_api_x", server.takeRequest().headers["Authorization"])
        assertNull(elsewhere.takeRequest().headers["Authorization"])
        elsewhere.close()
    }

    @Test
    fun `an answer is JSON, text or nothing`() = runBlocking {
        val client = client()
        answer("""{"a":1}""")
        assertEquals(1, client.get("/api/x")["a"].int)
        answer("OK")
        assertEquals(JsonValue.Str("OK"), client.get("/api/x"))
        answer("")
        assertEquals(JsonValue.Null, client.get("/api/x"))
    }

    @Test
    fun `a refusal says so, and a 401 tells the app`() = runBlocking {
        val client = client()
        var signedOut = 0
        client.onUnauthorized = { signedOut++ }
        answer("""{"error":"rate_limited"}""", 429, "Retry-After" to "7")
        assertEquals(7.0, assertFailsWith<ApiError> { client.get("/api/x") }.retryAfter)
        assertEquals(0, signedOut)
        answer("""{"error":"login_required"}""", 401)
        assertTrue(assertFailsWith<ApiError> { client.get("/api/x") }.isUnauthorized)
        assertEquals(1, signedOut)
    }

    @Test
    fun `no answer is an error with words, not a crash`() = runBlocking {
        val client = client()
        server.close()
        val error = assertFailsWith<ApiError> { client.get("/api/x") }
        assertEquals(0 to ApiError.NETWORK, error.status to error.code)
        assertTrue(error.message.startsWith("Could not connect to"), error.message)
    }

    @Test
    fun `each way of not answering has its words`() {
        for ((cause, words) in mapOf(
            UnknownHostException() to "Could not find nas:8989. Check the address and your connection.",
            SocketTimeoutException() to "nas:8989 did not answer in time.",
            ConnectException() to "Could not connect to nas:8989.",
            SSLHandshakeException("no trust anchor") to "The secure connection to nas:8989 failed: no trust anchor",
            UnknownServiceException() to "The app does not connect to nas:8989 without encryption.",
            IOException() to "The connection to nas:8989 was lost.",
        )) {
            assertEquals(words, noAnswer(cause, "nas:8989").message)
        }
    }

    @Test
    fun `a stream comes a line at a time`() = runBlocking {
        val client = client()
        answer("{\"type\":\"chat\"}\n\nnot json\n{\"type\":\"done\"}\n")
        assertEquals(listOf("chat", "done"), client.lines("POST", "/api/ai/chat").toList().map { it["type"].string })
        assertEquals("application/x-ndjson", server.takeRequest().headers["Accept"])

        // The first line is there before the last is sent, and letting go ends the request.
        server.enqueue(
            MockResponse.Builder().body("{\"type\":\"chat\"}\n" + "{\"type\":\"delta\"}\n".repeat(1000))
                .throttleBody(64, 100, TimeUnit.MILLISECONDS).build(),
        )
        val started = System.nanoTime()
        assertEquals("chat", client.lines("POST", "/api/ai/chat").first()["type"].string)
        assertTrue(System.nanoTime() - started < 5_000_000_000, "the stream was read to its end")

        answer("""{"error":"daily_cap_reached"}""", 429)
        assertEquals("daily_cap_reached", assertFailsWith<ApiError> { client.lines("POST", "/api/ai/chat").toList() }.code)
    }

    @Test
    fun `the live socket says when it is open and when it is gone`() = runBlocking {
        val client = client()
        answer("{}", 200, "Set-Cookie" to "session=one; Path=/")
        client.get("/api/frames")
        server.takeRequest()
        server.enqueue(
            MockResponse.Builder().webSocketUpgrade(
                object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        webSocket.send("""{"event":"pong"}""")
                        webSocket.send("""{"event":"update_frame","data":{"id":3,"status":"ready"}}""")
                        webSocket.close(1001, "restarting")
                    }
                },
            ).build(),
        )
        val events = mutableListOf<LiveEvent>()
        FrameOsService(client).liveUpdates().first { events += it; it is LiveEvent.Disconnected }
        assertEquals(
            listOf(LiveEvent.Connected, LiveEvent.UpdateFrame(jsonObject("id" to 3, "status" to "ready").entries), LiveEvent.Disconnected),
            events,
        )
        val request = server.takeRequest()
        assertEquals("/api/frames/updates", request.url.encodedPath)
        assertEquals("session=one", request.headers["Cookie"])
        assertEquals(client.account.origin, request.headers["Origin"])
    }

    @Test
    fun `a backend's MCP tool answers, or refuses in its own words`() = runBlocking {
        val client = client(PlaneKind.BACKEND, AccountCredentials(bearer = "b"))
        answer("""{"result":{"structuredContent":{"backend_version":"2026.12.3+abc"}}}""")
        assertEquals("2026.12.3", UpgradeStops.normalize(client.mcpTool("account_info")["backend_version"].string))
        val sent = JsonValue.parse(server.takeRequest().body!!.utf8())
        assertEquals("account_info", sent["params"]["name"].string)
        assertEquals(jsonObject(), sent["params"]["arguments"])

        answer("""{"result":{"content":[{"type":"text","text":"{\"ok\":true}"}]}}""")
        assertEquals(true, client.mcpTool("x")["ok"].bool)
        answer("""{"result":{"isError":true,"content":[{"type":"text","text":"No such frame"}]}}""")
        assertEquals("No such frame", assertFailsWith<ApiError> { client.mcpTool("x") }.message)
        answer("""{"error":{"code":-32601,"message":"Unknown tool"}}""")
        assertEquals("Unknown tool", assertFailsWith<ApiError> { client.mcpTool("x") }.message)
    }
}
