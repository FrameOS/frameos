package net.frameos.kit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Both planes' refusals, read the same way. */
class ApiErrorTest {
    private fun error(status: Int, body: String, retryAfter: String? = null) = ApiError.from(status, body.toByteArray(), retryAfter)

    @Test
    fun `a refusal is a sentence`() {
        assertEquals("This frame is not active.", error(409, """{"error":"frame_not_active"}""").message)
        assertEquals("Frame not found", error(400, """{"detail":"Frame not found"}""").message)
        assertEquals("field required", error(422, """{"detail":[{"loc":["body","x"],"msg":"field required"}]}""").message)
        assertEquals("Weird thing happened.", error(400, """{"error":"weird_thing_happened"}""").message)
        assertTrue("code" in error(403, """{"error":"second_factor_required"}""").message)
        assertEquals("Bad gateway", error(502, "Bad gateway").message)
        assertEquals("The server answered with an error (502).", error(502, "<html>nginx</html>").message)
        assertEquals("The server answered with an error (500).", error(500, "").message)
    }

    @Test
    fun `signed out and sudo mode`() {
        val signedOut = error(401, "")
        assertTrue(signedOut.isUnauthorized && signedOut.code == "login_required")
        assertTrue(error(403, """{"error":"reauth_required"}""").needsReauth)
    }

    @Test
    fun `how long to wait`() {
        assertEquals(12.0, error(429, """{"error":"rate_limited","retry_after":12}""").retryAfter)
        assertEquals(30.0, error(429, """{"error":"rate_limited"}""", retryAfter = "30").retryAfter)
    }

    @Test
    fun `the plan's cloud-rendered frames are used up`() {
        fun words(max: Int) = error(403, """{"error":"cloud_rendered_frame_quota_exceeded","max_cloud_rendered_frames":$max}""").message
        assertEquals("Your plan has no frames rendered on FrameOS Cloud. A paid plan includes them.", words(0))
        assertEquals(
            "Your plan renders 2 frames on FrameOS Cloud, and all of them are in use. Free one up or move to a larger plan.", words(2),
        )
    }
}
