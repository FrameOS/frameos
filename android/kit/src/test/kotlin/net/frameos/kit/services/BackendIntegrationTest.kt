package net.frameos.kit.services

import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import net.frameos.kit.contracts.AdoptFrame
import net.frameos.kit.contracts.ButtonBinding
import net.frameos.kit.contracts.ButtonBindings
import net.frameos.kit.contracts.DeployProgress
import net.frameos.kit.contracts.FrameStatus
import net.frameos.kit.contracts.UpgradeStops
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.ApiPaths
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.MemoryStore
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable

/**
 * The app's backend path against a real self-hosted backend: sign-up (an empty
 * backend) or sign-in (ios/bin/test-backend's user), the API token, frames,
 * scenes through the backend's MCP, settings, photos, the live socket,
 * sign-out. Skipped unless FRAMEOS_IT_BACKEND names one (e.g.
 * http://127.0.0.1:8997): it creates frames there and deletes them. README.md
 * "Tests" has the recipe.
 */
@EnabledIfEnvironmentVariable(named = "FRAMEOS_IT_BACKEND", matches = "http.*")
class BackendIntegrationTest {
    private fun environment(name: String, otherwise: String) = System.getenv(name)?.ifEmpty { null } ?: otherwise

    private val address by lazy { environment("FRAMEOS_IT_BACKEND", "").toHttpUrl() }

    // ios/bin/test-backend's first user; an empty backend gets it too.
    private val email = environment("FRAMEOS_IT_EMAIL", "tester@example.com")
    private val password = environment("FRAMEOS_IT_PASSWORD", "frameos-test-1")
    private val host = KitHost(MemoryStore())
    private val auth = AuthService(host)

    private suspend fun signedIn(): FrameOsService {
        val signUp = !auth.backendHasFirstUser(address)
        val account = auth.backendSignIn(address, email, password, signUp).account
        assertNotNull(account.projectId)
        // What the store keeps brings the same account back.
        val kept = assertNotNull(AccountCredentials.load(host.secrets, account.id))
        assertEquals(true, kept.bearer?.startsWith("fb_api"), "a year-long token, not the JWT")
        assertTrue(kept.cookies.any { it.name == "frameos_session" }, "the socket's cookie")
        return FrameOsService(ApiClient(account, kept, host))
    }

    private suspend fun FrameOsService.create(vararg settings: Pair<String, Any?>): Frame {
        val body = jsonObject("server_host" to "127.0.0.1:8997", *settings)
        return frame(assertNotNull(client.post("/api/frames/new", body)["frame"]["id"].string))
    }

    private suspend fun FrameOsService.createPi(name: String) = create("name" to name, "frame_host" to "127.0.0.1", "mode" to "rpios")

    /** Layouts on a frame of its own, deleted after. */
    @Test
    fun layouts() = runBlocking {
        val service = signedIn()
        val frame = service.createPi("Android layouts frame")
        try {
            layoutRoundTrip(service, frame.id)
        } finally {
            service.delete(frame)
        }
    }

    /**
     * What a backend has to update to, and the request that does it: a Pi gets
     * a full deploy (this one is not there, so it fails), a virtual frame
     * nothing.
     */
    @Test
    fun updates() = runBlocking {
        val service = signedIn()
        val releases = service.releases()
        assertNotNull(UpgradeStops.normalize(releases.backendVersion), releases.backendVersion)

        val pi = service.create("name" to "Android update frame", "frame_host" to "frame.invalid", "mode" to "rpios")
        assertNull(releases.offer(pi), "never deployed: an install, not an update")
        service.updateFirmware(pi)
        assertEquals("linux_full", DeployProgress.view(service.frame(pi.id))?.kind)
        service.delete(pi)

        val virtual = service.create("name" to "Android virtual frame", "frame_host" to "", "mode" to "embedded", "platform" to "virtual")
        assertFailsWith<ApiError> { service.updateFirmware(virtual) }
        service.delete(virtual)
    }

    /**
     * Add frame: a virtual one, whose link anyone can open, and what an
     * adoption of a frame that is not there says.
     */
    @Test
    fun `adding frames`() = runBlocking {
        val service = signedIn()
        assertEquals("${address.host}:${address.port}", service.newFrameServerHost())
        val made = service.createVirtualFrame("Android virtual frame", 1280, 720, colorMode = "bw")
        assertEquals("Android virtual frame", made.frame.name)
        assertEquals(1280 to 720, made.frame["width"].int to made.frame["height"].int)
        assertEquals("bw", made.frame.deviceConfig["colorMode"].string)
        val url = assertNotNull(made.viewUrl)
        OkHttpClient().newCall(Request.Builder().url(url).build()).execute().use { assertEquals(200, it.code, "$url with no sign-in") }
        service.delete(made.frame)

        val known = service.frames().map { it.id }.toSet()
        val nowhere = AdoptFrame(host = "127.0.0.1", port = "9", code = "123456", serverHost = "10.0.0.5:8989")
        val silent = assertFailsWith<ApiError> { service.adoptFrame(nowhere) }
        assertTrue("127.0.0.1:9" in silent.message, silent.message)
        val loopback = assertFailsWith<ApiError> { service.adoptFrame(nowhere.copy(serverHost = "localhost:8989")) }
        assertTrue("cannot reach this backend at localhost" in loopback.message, loopback.message)
        assertEquals(known, service.frames().map { it.id }.toSet(), "a refused adoption leaves nothing behind")
    }

    @Test
    fun `end to end`() = runBlocking {
        val service = signedIn()
        val client = service.client

        // A Pi as the web's SSH setup makes one (the app does not).
        var frame = service.createPi("Android test frame")
        suspend fun reload() { frame = service.frame(frame.id) }
        assertTrue(service.frames().any { it.id == frame.id })
        assertEquals("waiting for first deploy", FrameStatus.activity(frame, PlaneKind.BACKEND))
        assertEquals(emptyList(), service.installedScenes(frame))

        // Install raw scenes through the backend's own MCP tool: fresh ids.
        val scene = jsonObject(
            "id" to "android-test-scene", "name" to "Hello", "nodes" to emptyList<Any>(), "edges" to emptyList<Any>(),
            "fields" to listOf(mapOf("name" to "title", "type" to "string", "access" to "public", "value" to "Hi")),
            "settings" to mapOf("execution" to "interpreted"),
        )
        val cover = "/api/repositories/system/samples/templates/Analog clock face/image"
        val outcome = service.backendInstall(frame, jsonObject("scenes" to listOf(scene), "name" to "Hello").entries, activate = false, cover)
        assertEquals("Installed and deploying.", outcome.message)
        reload()
        val installed = service.installedScenes(frame).single()
        assertEquals("Hello", installed.name)
        assertNotEquals("android-test-scene", installed.id, "ids are made fresh")
        assertEquals(listOf("title", "refreshInterval"), installed.fields.map { it.name })
        // Its picture is the catalog cover until the frame draws it, not the
        // backend's placeholder (which it serves with no-store).
        val picture = client.bytes(framePath(frame, "/scene_images/${ApiPaths.encodePath(installed.id)}"))
        assertEquals("private, max-age=86400", picture.headers["Cache-Control"])

        // A store scene is granted the keys it declares, as on the cloud.
        val app = mapOf("keyword" to "photos", "sources" to mapOf("config.json" to """{"name":"Photos","settings":["unsplash"]}"""))
        val storeScene = jsonObject(
            "id" to "android-store-scene", "name" to "Store photos", "edges" to emptyList<Any>(),
            "origin" to mapOf("storeSceneId" to "0b3f7c1e-1111-4222-8333-944455556666"),
            "nodes" to listOf(mapOf("id" to "n1", "type" to "app", "position" to mapOf("x" to 0, "y" to 0), "data" to app)),
        )
        service.backendInstall(frame, jsonObject("scenes" to listOf(storeScene), "name" to "Store photos").entries, activate = false)
        reload()
        assertEquals(listOf("unsplash"), frame["service_setting_groups"].items.map { it.string })
        service.removeScene(frame, service.installedScenes(frame).first { it.name == "Store photos" })
        reload()

        // Settings, schedule, button actions and voice switches save on the backend.
        service.saveSettings(frame, jsonObject("metrics_interval" to 600, "rotate" to 90).entries)
        reload()
        assertEquals(600.0 to 90, frame["metrics_interval"].double to frame.rotate)
        val entry = ScheduleEvent.new(installed.id, hour = 8, minute = 30, weekday = 8)
        service.saveSchedule(frame, FrameSchedule(listOf(entry), disabled = false))
        val binding = ButtonBinding(ButtonBinding.Gesture.Button("LEFT", "longPress"), "prevScene")
        service.saveEventMap(frame, ButtonBindings.rules(listOf(binding), emptyList()))
        val noAlbums = VoicePermissions().with(VoicePermissions.Permission.USE_ALBUMS, false)
        service.saveVoicePermissions(frame, noAlbums)
        reload()
        assertEquals(listOf(8 to 30), service.schedule(frame).events.map { it.hour to it.minute })
        assertEquals(listOf(binding), ButtonBindings.split(service.eventMap(frame).orEmpty()).first)
        assertEquals(noAlbums, VoicePermissions.of(frame, PlaneKind.BACKEND))

        // Remove it again (saved without it, deploy queued).
        service.removeScene(frame, installed)
        reload()
        assertEquals(emptyList(), service.installedScenes(frame))

        // Reads that need no device.
        assertEquals(emptyList(), service.commands(frame))
        service.logs(frame)
        service.metrics(frame)
        service.states(frame)
        assertTrue(service.catalog().items.isNotEmpty())
        service.catalog(mine = true)
        assertTrue(service.serviceSettings().isNotEmpty())

        // Photos: the same contract as the cloud.
        assertTrue(service.photosStatus().ready)
        service.createAlbum("Android test")
        val png = Base64.getDecoder().decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==",
        )
        assertEquals("Android test/dot.png", service.uploadPhoto("Android test", "dot.png", png))
        assertEquals("Android test/dot (2).png", service.uploadPhoto("Android test", "dot.png", png), "a name already taken")
        val photo = service.photos("Android test").first { it.name == "dot.png" }
        assertEquals(2, photo.width)
        service.photoThumbnail(photo.path, photo.version)
        assertTrue(service.photoFile(photo.path).contentEquals(png), "stored byte for byte")
        service.renamePhoto(photo.path, "pixel.png")
        val share = service.createShare("Android test", "Android")
        assertTrue(share.token.startsWith("pk_") && service.shareUrl(share).startsWith("http"))
        service.deleteShare(share)
        service.deletePhotos(listOf("Android test"))
        assertEquals(emptyList(), service.photos(""))

        // The live socket opens with the login's cookie.
        assertIs<LiveEvent.Connected>(withTimeout(10.seconds) { service.liveUpdates().first() })

        // Clean up and sign out: the session and the token are both gone.
        service.delete(frame)
        val kept = client.currentCredentials
        auth.signOut(client)
        for (credentials in listOf(AccountCredentials(), kept.copy(bearer = null), kept.copy(cookies = emptyList()))) {
            assertTrue(assertFailsWith<ApiError> { ApiClient(service.account, credentials, host).get("/api/frames") }.isUnauthorized)
        }
    }
}
