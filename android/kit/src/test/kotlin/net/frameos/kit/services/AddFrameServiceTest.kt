package net.frameos.kit.services

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import net.frameos.kit.clientOf
import net.frameos.kit.contracts.AdoptFrame
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string
import net.frameos.kit.frameOf

/** Adding a frame, against a plane that answers what the real ones do. */
class AddFrameServiceTest {
    private val server = MockWebServer()

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    private fun service(kind: PlaneKind) = FrameOsService(clientOf(kind, server.url("/").toString()))

    private fun answer(body: String, code: Int = 200) = server.enqueue(MockResponse(code = code, body = body))

    @Test
    fun `a frame waiting with a code`() = runBlocking {
        answer(
            """{"client_kind":"frame","expires_at":"2030-01-01T00:00:00Z","local_origin":"http://uus2w.local:8787",
              "public_display_name":"uus2w","requested_scopes":[],"status":"pending","user_code":"H7LU-JLWN"}""",
        )
        val request = service(PlaneKind.CLOUD).deviceLinkRequest("H7LUJLWN")
        assertEquals("/api/device/request?user_code=H7LUJLWN", server.takeRequest().target)
        assertTrue(request.canLink)
        assertNull(request.refusal)
        assertEquals(listOf("H7LU-JLWN", "uus2w", "http://uus2w.local:8787"), listOf(request.code, request.name, request.localOrigin))

        answer("""{"error":"reauth_required","reauth":{"methods":{"password":true}}}""", code = 403)
        assertTrue(assertFailsWith<ApiError> { service(PlaneKind.CLOUD).approveDeviceLink(request) }.needsReauth)
        val sent = server.takeRequest()
        assertEquals("/api/device/authorize", sent.target)
        assertEquals(jsonObject("user_code" to "H7LU-JLWN"), JsonValue.parse(sent.body!!.utf8()))
    }

    @Test
    fun `no frame with that code`() = runBlocking {
        answer("""{"error":"invalid_user_code"}""", code = 404)
        val refused = assertFailsWith<ApiError> { service(PlaneKind.CLOUD).deviceLinkRequest("AAAAAAAA") }
        assertTrue(refused.message.startsWith("No frame is waiting with that code."), refused.message)
    }

    @Test
    fun `what the app does not approve`() {
        fun request(vararg fields: Pair<String, Any?>) = DeviceLinkRequest.of(jsonObject(*fields), "AAAAAAAA")
        val backend = request("client_kind" to "backend", "status" to "pending")
        assertFalse(backend.canLink)
        assertEquals("FrameOS backend", backend.name)
        assertTrue("backend" in backend.refusal.orEmpty())
        assertFalse(request("client_kind" to "frame", "status" to "pending", "scope_change" to true).canLink)
        assertEquals("That code ran out. Ask the frame for a new one.", request("client_kind" to "frame", "status" to "expired").refusal)
    }

    @Test
    fun `adopting a frame`() = runBlocking {
        answer("""{"frame":{"id":4,"name":"Kitchen"}}""")
        val adoption = AdoptFrame(host = "10.0.0.42", code = "123456", serverHost = "10.0.0.5:8989")
        assertEquals("Kitchen", service(PlaneKind.BACKEND).adoptFrame(adoption).displayName)
        val sent = server.takeRequest()
        assertEquals("/api/projects/3/frames/adopt", sent.target)
        assertEquals(adoption.requestBody, JsonValue.parse(sent.body!!.utf8()))
    }

    @Test
    fun `a virtual frame on the cloud`() = runBlocking {
        answer("""{"frame":{"id":"f1","name":"Wall"},"virtual":{"view_url":"https://cloud.frameos.net/v/vf_abc"}}""")
        val made = service(PlaneKind.CLOUD).createVirtualFrame(" Wall ", 800, 480, timeZone = "Europe/Brussels")
        assertEquals("f1" to "https://cloud.frameos.net/v/vf_abc", made.frame.id to made.viewUrl)
        val sent = JsonValue.parse(server.takeRequest().body!!.utf8())
        assertEquals(jsonObject("name" to "Wall", "width" to 800, "height" to 480, "timezone" to "Europe/Brussels"), sent)
    }

    @Test
    fun `a virtual frame on a backend gets its size after it is made`() = runBlocking {
        answer("""{"defaults":{"backendHost":"frames.lan"}}""")
        answer("""{"frame":{"id":7}}""")
        answer("{}")
        answer("""{"frame":{"id":7,"name":"Virtual frame","device_config":{"viewToken":"abc_-1"}}}""")
        val made = service(PlaneKind.BACKEND).createVirtualFrame(" ", 1280, 720, colorMode = "bw")
        assertEquals(server.url("/api/frames/7/virtual/page?k=abc_-1").toString(), made.viewUrl)
        server.takeRequest()
        val created = JsonValue.parse(server.takeRequest().body!!.utf8())
        assertEquals("Virtual frame" to "bw", created["name"].string to created["device_config"]["colorMode"].string)
        assertTrue(created["server_host"].string!!.startsWith("frames.lan:"))
        val sized = server.takeRequest()
        assertEquals("/api/projects/3/frames/7", sized.target)
        assertEquals(1280 to 720, JsonValue.parse(sized.body!!.utf8()).let { it["width"].int to it["height"].int })
        // A frame without a token has no link to hand out.
        assertNull(service(PlaneKind.BACKEND).backendViewUrl(frameOf("id" to 7)))
    }
}
