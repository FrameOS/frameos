package net.frameos.kit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import net.frameos.kit.RepoFixtures
import net.frameos.kit.clientOf
import okio.Buffer

/** The Android runner of docs/api-path-fixtures.json, and the URLs the client builds. */
class ApiPathsTest {
    @Test
    fun `project scoping matches the SPA`() {
        for (case in RepoFixtures.cases(RepoFixtures.json("docs/api-path-fixtures.json"), "cases", atLeast = 20)) {
            val path = case["path"].string.orEmpty()
            assertEquals(case["scoped"].bool, ApiPaths.isProjectScoped(path), path)
        }
    }

    @Test
    fun `a backend's urls are scoped`() {
        val client = clientOf(PlaneKind.BACKEND)
        fun url(path: String, vararg query: Pair<String, String?>) = client.url(path, query.toMap()).toString()
        assertEquals("http://frames.local:8989/api/projects/3/frames/7/event/render", url("/api/frames/7/event/render"))
        assertEquals("http://frames.local:8989/api/login", url("/api/login"))
        assertEquals(
            "http://frames.local:8989/api/projects/3/photos/files?path=Trips/Rome%20%26%20Pisa",
            url("/api/photos/files", "path" to "Trips/Rome & Pisa"),
        )
        assertEquals(
            "http://frames.local:8989/api/projects/3/frames/7/scene_images/system/index?thumb=1",
            url("/api/frames/7/scene_images/system/index", "thumb" to "1", "no" to null),
        )
    }

    @Test
    fun `the cloud's are as written`() {
        val client = clientOf(PlaneKind.CLOUD)
        assertEquals("https://cloud.frameos.net/api/frames", client.url("/api/frames").toString())
        assertEquals("https://cloud.frameos.net/api/store/browse?q=a%2Bb", client.url("/api/store/browse", mapOf("q" to "a+b")).toString())
        assertEquals("a+b ä=&?", client.url("/api/x", mapOf("q" to "a+b ä=&?")).queryParameter("q"))
    }

    @Test
    fun `paths are encoded once`() {
        val client = clientOf(PlaneKind.CLOUD)
        val path = "/api/frames/${ApiPaths.segment("f 1")}/scene_images/${ApiPaths.encodePath("my scene/ä")}"
        assertEquals("https://cloud.frameos.net/api/frames/f%201/scene_images/my%20scene/%C3%A4", client.url(path).toString())
        assertEquals("/api/ai/chats/a%25b%2Fc", client.url("/api/ai/chats/${ApiPaths.segment("a%b/c")}").encodedPath)
        assertEquals("/backend/api/frames", clientOf(PlaneKind.CLOUD, "https://x.example/backend/").url("/api/frames").encodedPath)
    }

    /** The HTTP client resolves `..`, so an id holding one would name another route of the plane. */
    @Test
    fun `an id cannot climb to another route`() {
        val client = clientOf(PlaneKind.BACKEND)
        for (id in listOf("../../user", "..", "a/../../b", ".", "a/./b")) {
            assertFailsWith<ApiError>(id) { client.url("/api/frames/7/scene_images/${ApiPaths.encodePath(id)}/copy") }
        }
        assertFailsWith<ApiError> { client.url("/api/frames/7/scene_images/%2E%2e/copy") }
        client.url("/api/frames/7/scene_images/a..b/...")
    }

    @Test
    fun `the cloud takes the origin and a backend the bearer`() {
        val cloud = clientOf(PlaneKind.CLOUD).request("POST", "/api/frames/x/event/render", body = ApiClient.Body.Json(jsonObject()))
        assertEquals("https://cloud.frameos.net", cloud.header("Origin"))
        assertNull(cloud.header("Authorization"))
        // Exactly this, no charset: the backend's event route compares it.
        assertEquals("application/json", cloud.body?.contentType().toString())

        val backend = clientOf(PlaneKind.BACKEND, credentials = AccountCredentials(bearer = "fb_api_x"))
            .request("POST", "/api/frames/1/assets/mkdir", body = ApiClient.Body.Form(mapOf("path" to "a b/c")))
        assertEquals("Bearer fb_api_x", backend.header("Authorization"))
        assertNull(backend.header("Origin"))
        assertEquals("path=a%20b%2Fc", Buffer().also { backend.body!!.writeTo(it) }.readUtf8())
    }
}
