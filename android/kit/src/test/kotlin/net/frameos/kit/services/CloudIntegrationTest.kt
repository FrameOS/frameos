package net.frameos.kit.services

import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.random.Random
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import net.frameos.kit.contracts.EnrolledFrame
import net.frameos.kit.contracts.LinkCode
import net.frameos.kit.core.Account
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.MemoryStore
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.CatalogItem
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable

/**
 * Read-only probes of a FrameOS Cloud: the sign-in's Origin handling and error
 * shapes, the public store, a signed-out read. Creates nothing. Skipped unless
 * FRAMEOS_IT_CLOUD names one (e.g. http://localhost:3000).
 */
@EnabledIfEnvironmentVariable(named = "FRAMEOS_IT_CLOUD", matches = "http.*")
class CloudProbeTest {
    private val address by lazy { System.getenv("FRAMEOS_IT_CLOUD").toHttpUrl() }
    private val host = KitHost()
    private val service by lazy { FrameOsService(ApiClient(Account(PlaneKind.CLOUD, address, ""), AccountCredentials(), host)) }

    @Test
    fun `a wrong password is invalid credentials, not a missing origin`() = runBlocking {
        val error = assertFailsWith<ApiError> {
            AuthService(host).cloudSignIn(address, "nobody-android-probe@example.invalid", "wrong-password")
        }
        assertEquals("invalid_credentials", error.code, error.message)
        assertEquals("That email and password do not match.", error.message)
    }

    @Test
    fun `signed out reads are 401`() = runBlocking {
        val error = assertFailsWith<ApiError> { service.frames() }
        assertTrue(error.isUnauthorized && error.code == "login_required")
    }

    @Test
    fun `the public store parses`() = runBlocking {
        val items = service.catalog().items
        for (item in items) {
            assertTrue(item.id.isNotEmpty() && item.name.isNotEmpty())
            assertEquals(item.id, assertIs<CatalogItem.Source.CloudStore>(item.source).sceneId)
        }
    }
}

/**
 * The app's cloud path, signed in, against a cloud you can write to (a local
 * dev server, never production): the session and its Origin, frames and their
 * commands, a scene installed, activated and removed, settings, schedule,
 * photos, the account, sign-out. Skipped unless FRAMEOS_IT_CLOUD_EMAIL and
 * FRAMEOS_IT_CLOUD_PASSWORD name a verified account without two-factor sign-in
 * on FRAMEOS_IT_CLOUD that has a frame (a virtual frame does: the hub runs its
 * device).
 */
@EnabledIfEnvironmentVariable(named = "FRAMEOS_IT_CLOUD_EMAIL", matches = ".+")
class CloudIntegrationTest {
    private val address by lazy { System.getenv("FRAMEOS_IT_CLOUD").toHttpUrl() }
    private val host = KitHost(MemoryStore())
    private val auth = AuthService(host)

    private suspend fun signedIn(): FrameOsService {
        val step = auth.cloudSignIn(address, System.getenv("FRAMEOS_IT_CLOUD_EMAIL"), System.getenv("FRAMEOS_IT_CLOUD_PASSWORD"))
        val account = assertIs<CloudStep.Done>(step, "use an account without two-factor sign-in").signedIn.account
        // What the store keeps brings the same account back.
        val kept = assertNotNull(AccountCredentials.load(host.secrets, account.id))
        assertTrue(kept.cookies.any { "session" in it.name }, "the session cookie")
        return FrameOsService(ApiClient(account, kept, host))
    }

    private suspend fun FrameOsService.firstFrame() = frame(assertNotNull(frames().firstOrNull(), "the account has no frame").id)

    @Test
    fun layouts() = runBlocking {
        val service = signedIn()
        layoutRoundTrip(service, service.firstFrame().id)
    }

    /**
     * Add frame's "Link a frame that already runs", both sides: this test is the
     * frame that asks (the runtime's cloud/device_flow.nim) and enrolls.
     */
    @Test
    fun `linking by code`() = runBlocking {
        val service = signedIn()
        fun asFrame(path: String, body: JsonValue, bearer: String? = null): JsonValue {
            val request = Request.Builder().url(address.newBuilder().addPathSegments(path).build())
                .post(body.encode().toRequestBody("application/json".toMediaType()))
            bearer?.let { request.header("Authorization", "Bearer $it") }
            return OkHttpClient().newCall(request.build()).execute().use { JsonValue.parse(it.body.string()) }
        }
        fun ask(): Pair<String, String> {
            val started = asFrame(
                "api/device/start",
                jsonObject(
                    "client_kind" to "frame", "public_display_name" to "Android linked frame", "local_origin" to "http://10.0.0.42:8787",
                    "scopes" to listOf("frame:link", "frame:managed"),
                ),
            )
            return assertNotNull(started["device_code"].string) to assertNotNull(started["user_code"].string)
        }

        // Not mine: the code is spent.
        val (_, other) = ask()
        service.denyDeviceLink(service.deviceLinkRequest(other))
        assertFalse(service.deviceLinkRequest(other).canLink)

        val (device, code) = ask()
        // As typed: the dash left out, lower case.
        val waiting = service.deviceLinkRequest(LinkCode.input(code.lowercase().replace("-", "")))
        assertTrue(waiting.canLink)
        assertEquals("Android linked frame" to "http://10.0.0.42:8787", waiting.name to waiting.localOrigin)
        val known = service.frames().map { it.id }.toSet()
        service.approveDeviceLink(waiting)
        assertNull(EnrolledFrame.find(service.frames(), known), "it has not enrolled yet")

        val token = assertNotNull(asFrame("api/device/poll", jsonObject("device_code" to device))["access_token"].string)
        val key = Base64.getEncoder().encodeToString(Random.nextBytes(32))
        val enrollment = jsonObject("name" to "Android linked frame", "public_key" to key, "hardware" to mapOf("platform" to "pi-zero2w"))
        asFrame("api/frames/enroll", enrollment, bearer = token)
        val frame = assertNotNull(EnrolledFrame.find(service.frames(), known))
        assertEquals("Android linked frame", frame.displayName)
        assertNotEquals("pending", frame.status)
        service.delete(frame)
    }

    /** Add frame's virtual frame, on a plan that has them (else the refusal says why). */
    @Test
    fun `a virtual frame`() = runBlocking {
        val service = signedIn()
        try {
            val made = service.createVirtualFrame("Android virtual frame", 800, 480)
            assertEquals("Android virtual frame", made.frame.displayName)
            val url = assertNotNull(made.viewUrl)
            OkHttpClient().newCall(Request.Builder().url(url).build()).execute().use { assertEquals(200, it.code, "$url with no sign-in") }
            service.delete(made.frame)
        } catch (refused: ApiError) {
            if (refused.code != "cloud_rendered_frame_quota_exceeded") throw refused
            assertFalse("_" in refused.message, refused.message)
        }
    }

    @Test
    fun `end to end`() = runBlocking {
        val service = signedIn()
        val client = service.client
        fun ActionOutcome.accepted() = also { assertNotEquals(ActionOutcome.Kind.FAILED, it.kind, it.message) }

        // The account.
        service.accountSummary()
        service.serviceSettings()
        service.chats()
        assertTrue(service.cloudAccountHasPassword())
        service.releases()

        // A frame: commands and reads.
        var frame = service.firstFrame()
        service.render(frame).accepted()
        val command = assertNotNull(service.commands(frame).firstOrNull { it.type == "render" })
        assertEquals("Render now", command.label)
        service.cancelCommand(frame, command)
        assertFalse(service.commands(frame).any { it.id == command.id })
        service.logs(frame, limit = 10)
        service.metrics(frame)
        service.states(frame)

        // A scene of the account's own, installed, shown, scheduled and removed.
        val sceneName = "Android test ${System.currentTimeMillis()}"
        val content = jsonObject(
            "id" to "android-it-${System.currentTimeMillis()}", "name" to sceneName, "nodes" to emptyList<Any>(), "edges" to emptyList<Any>(),
            "fields" to listOf(mapOf("name" to "title", "type" to "string", "access" to "public", "value" to "Hi")),
        )
        assertNotNull(service.createStoreScene(sceneName, listOf(content)))
        val item = service.catalog(mine = true).items.first { it.name == sceneName }
        service.install(item, frame, activate = true).accepted()
        val installed = assertNotNull(service.installedScenes(frame).firstOrNull { it.name == sceneName }, "$sceneName is not on the list")
        assertEquals(listOf("title", "refreshInterval"), installed.fields.map { it.name })
        service.activate(frame, installed.id, jsonObject("title" to "Yo").entries).accepted()

        service.saveSettings(frame, jsonObject("rotate" to 90).entries).accepted()
        val entry = ScheduleEvent.new(installed.id, hour = 7, minute = 15, weekday = 8)
        service.saveSchedule(frame, FrameSchedule(listOf(entry), disabled = false)).accepted()
        val noAlbums = VoicePermissions().with(VoicePermissions.Permission.USE_ALBUMS, false)
        service.saveVoicePermissions(frame, noAlbums)
        service.rename(frame, "Android")
        frame = service.frame(frame.id)
        assertEquals("Android", frame.name)
        assertEquals(listOf(7 to 15), service.schedule(frame).events.map { it.hour to it.minute })
        assertEquals(noAlbums, VoicePermissions.of(frame, PlaneKind.CLOUD))

        service.removeScene(frame, installed).accepted()
        assertFalse(service.installedScenes(frame).any { it.id == installed.id })

        // The live socket: the hub's /api/frames/updates, on the app's origin
        // in production (nginx). A dev server runs the hub on a port of its
        // own, so this is asked for: FRAMEOS_IT_CLOUD_LIVE=1.
        if (System.getenv("FRAMEOS_IT_CLOUD_LIVE") == "1") {
            assertIs<LiveEvent.Connected>(withTimeout(10.seconds) { service.liveUpdates().first() })
        }

        // Photos: the contract both planes serve.
        if (service.photosStatus().ready) {
            val album = "Android test ${System.currentTimeMillis()}"
            service.createAlbum(album)
            val png = Base64.getDecoder().decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==",
            )
            assertEquals("$album/dot.png", service.uploadPhoto(album, "dot.png", png))
            val photo = service.photos(album).single()
            assertEquals(2, photo.width)
            service.photoThumbnail(photo.path, photo.version)
            service.renamePhoto(photo.path, "pixel.png")
            val share = service.createShare(album, "Android")
            assertTrue(share.token.startsWith("pk_") && service.shareUrl(share).startsWith("http"))
            service.deleteShare(share)
            service.deletePhotos(listOf(album))
        }

        // Sign out: the session is gone.
        val kept = client.currentCredentials
        auth.signOut(client)
        assertTrue(assertFailsWith<ApiError> { ApiClient(service.account, kept, host).get("/api/frames") }.isUnauthorized)
    }

    /**
     * The web sign-in handoff (Google, Apple, passkeys) without a browser: a
     * password session plays the browser's, already signed in, so the cloud
     * asks first; "Continue" yields the code the app trades for a session of
     * its own, once.
     */
    @Test
    fun `web sign-in handoff`() = runBlocking {
        val browser = signedIn().client
        // Both ways back: the App Link, and the scheme a development build takes.
        val request = CloudWebSignIn(address, link = System.getenv("FRAMEOS_IT_CLOUD_SCHEME") == null)
        // Older than the request by more than the cloud's second of slack.
        delay(2.5.seconds)
        val visit = Request.Builder().url(request.url)
            .header("Cookie", browser.cookies().joinToString("; ") { "${it.name}=${it.value}" }).build()
        val ask = OkHttpClient.Builder().followRedirects(false).build().newCall(visit).execute()
            .use { request.url.resolve(assertNotNull(it.header("Location"))) }
        assertEquals("/login/app", ask?.encodedPath, "a session from before the request is asked about, not handed on")

        // "Continue as …"
        val pressed = browser.post("/api/auth/app/authorize", jsonObject("request" to ask?.queryParameter("request")))
        val callback = assertNotNull(pressed["redirect"].string)
        val app = auth.cloudFinishWebSignIn(request, callback, expecting = browser.account)
        assertEquals(browser.account.id, app.account.id, "kept under the account it confirmed")
        FrameOsService(app.client).frames()
        assertNotEquals(browser.cookies().map { it.value }, app.client.cookies().map { it.value }, "a session of the app's own")

        // A code is spent once.
        assertFailsWith<ApiError> { auth.cloudFinishWebSignIn(request, callback) }
        auth.endCloudSession(app.client)
    }
}
