package net.frameos.app

import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.util.concurrent.ConcurrentHashMap
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.json.JSONObject

/**
 * Add frame through the screens, on each plane: a frame linked to a cloud by
 * the code it shows ("Confirm it is you" on the way), one adopted by a
 * self-hosted backend. The plane is a stand-in on the phone itself; the iOS
 * app's AddFrameUITests are these.
 */
@RunWith(AndroidJUnit4::class)
class AddFrameTest : ScreenTest() {
    private val plane = MockWebServer()

    /** Answers by path, changed as the test goes on. */
    private val answers = ConcurrentHashMap<String, MockResponse>()
    private val bodies = ConcurrentHashMap<String, String>()

    private fun answer(path: String, body: String, code: Int = 200) {
        answers[path] = MockResponse(code = code, body = body)
    }

    @Before
    fun start() {
        signOutEverywhere()
        plane.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                request.body?.utf8()?.let { bodies[path] = it }
                return answers[path] ?: MockResponse(code = 404, body = "{}")
            }
        }
        plane.start()
    }

    @After
    fun stop() {
        signOutEverywhere()
        plane.close()
    }

    private fun addFrame() {
        shows("No frames yet")
        compose.onNodeWithContentDescription("Add frame").press()
    }

    @Test
    fun linksAFrameToTheCloudByItsCode() {
        answer("/api/auth/login", "{}")
        answer("/api/account/security", """{"email":"owner@example.com"}""")
        answer("/api/frames", """{"frames":[]}""")
        answer("/api/device/request", """{"error":"invalid_user_code"}""", 404)
        answer("/api/device/authorize", """{"error":"reauth_required","reauth":{"methods":{"password":true,"code":false,"passkey":false,"sign_in":false}}}""", 403)
        answer("/api/auth/reauth", "{}")
        answer("/api/auth/logout", "{}")
        control("Use another cloud address").press()
        fill("Cloud address", "http://127.0.0.1:${plane.port}")
        fill("Email", "owner@example.com")
        fill("Password", "hunter22")
        control("Sign in").press()

        addFrame()
        row("Link a frame that already runs").press()
        shows("Code from the frame")
        // No such code: said beside the field.
        field("Code from the frame").performTextInput("aaaa-aaaa")
        row("Find frame").press()
        shows("No frame is waiting with that code.", substring = true)
        // The link the frame's QR code holds is its code.
        answer(
            "/api/device/request",
            """{"client_kind":"frame","local_origin":"http://uus2w.local:8787","public_display_name":"uus2w","status":"pending","user_code":"H7LU-JLWN"}""",
        )
        fill("Code from the frame", "https://cloud.frameos.net/device?user_code=H7LU-JLWN")
        row("Find frame").press()
        shows("uus2w")
        row("Link this frame").press()

        // Sudo mode asks, and the approval goes out again after the answer.
        shows("Confirm it is you", substring = true)
        answer("/api/device/authorize", "{}")
        field("Password").performTextInput("hunter22")
        compose.onNodeWithText("Confirm").press()
        shows("Approved.", substring = true)
        assertTrue("H7LU-JLWN" in bodies["/api/device/authorize"].orEmpty())

        // It enrolls: its page opens in place of these, and Back is the list.
        answer("/api/frames", """{"frames":[$LINKED]}""")
        answer("/api/frames/f1", """{"frame":$LINKED}""")
        shows("Add scene")
        back()
        shows("Frames")
    }

    @Test
    fun adoptsAFrameIntoABackend() {
        answer("/api/has_first_user", """{"has_first_user":true}""")
        answer("/api/login", """{"access_token":"jwt","token_type":"bearer"}""")
        answer("/api/projects", """{"projects":[{"id":1}]}""")
        answer("/api/user/api_tokens", """{"token":"fb_api_device","api_token":{"id":3}}""")
        answer("/api/user", """{"email":"owner@example.com"}""")
        answer("/api/logout", "{}")
        answer("/api/user/api_tokens/3", "{}")
        answer("/api/projects/1/frames", """{"frames":[]}""")
        answer("/api/projects/1/settings", """{"defaults":{"backendHost":"10.0.0.5"}}""")
        answer("/api/projects/1/frames/adopt", """{"detail":"That code is not the one on the frame's screen"}""", 400)
        control("Sign in to a self-hosted backend").press()
        shows("Address")
        fill("Address", "http://127.0.0.1:${plane.port}")
        fill("Email", "owner@example.com")
        fill("Password", "hunter22")
        control("Sign in").press()

        addFrame()
        row("Adopt a frame that already runs").press()
        shows("10.0.0.5:${plane.port}")
        // What the frame's QR code says fills the address, the port and the code.
        field("Frame address").performTextInput("10.0.0.42:8787 123 456")
        row("Adopt frame").press()
        shows("That code is not the one on the frame's screen")
        answer("/api/projects/1/frames/adopt", """{"frame":$ADOPTED}""")
        answer("/api/projects/1/frames/7", """{"frame":$ADOPTED}""")
        row("Adopt frame").press()
        shows("Add scene")
        assertEquals(
            """{"code":"123456","frame_host":"10.0.0.42","frame_port":8787,"server_host":"10.0.0.5:${plane.port}"}""",
            JSONObject(bodies["/api/projects/1/frames/adopt"].orEmpty()).let { sent ->
                JSONObject().apply { for (key in sent.keys().asSequence().sorted()) put(key, sent.get(key)) }.toString()
            },
        )
        back()
        shows("Frames")
    }

    private companion object {
        const val LINKED = """{"id":"f1","name":"uus2w","status":"active","width":800,"height":480,"created_at":"2026-12-16T01:00:00Z"}"""
        const val ADOPTED = """{"id":7,"name":"Hallway","status":"ready","width":800,"height":480,"scenes":[]}"""
    }
}
