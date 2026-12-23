package net.frameos.kit.services

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import net.frameos.kit.RepoFixtures
import net.frameos.kit.clientOf
import net.frameos.kit.contracts.BatteryMetric
import net.frameos.kit.contracts.SceneLayouts
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string
import net.frameos.kit.frameOf
import net.frameos.kit.models.ActionOutcome
import net.frameos.kit.models.InstalledScene
import net.frameos.kit.models.LogLine
import net.frameos.kit.models.PendingCommand
import net.frameos.kit.models.SceneIds

/** The shapes both planes answer in, and the few requests whose body is more than its arguments. */
class ServicesTest {
    private val server = MockWebServer()

    @BeforeTest
    fun start() = server.start()

    @AfterTest
    fun stop() = server.close()

    private fun service(kind: PlaneKind) = FrameOsService(clientOf(kind, server.url("/").toString(), projectId = if (kind == PlaneKind.BACKEND) 1 else null))

    private fun answer(body: String = "{}", code: Int = 200) = server.enqueue(MockResponse(code = code, body = body))

    private fun RecordedRequest.json() = JsonValue.parse(body!!.utf8())

    @Test
    fun `action outcomes`() {
        // The cloud's queue, a Linux frame's "OK", an ESP32 command outcome.
        fun kind(value: JsonValue) = ActionOutcome.from(value).kind
        assertEquals(ActionOutcome.Kind.QUEUED, kind(jsonObject("command_id" to "x", "status" to "queued")))
        assertEquals(ActionOutcome.Kind.DONE, kind(JsonValue.Str("OK")))
        assertEquals(ActionOutcome.Kind.DONE, kind(jsonObject("status" to "applied", "applied" to true)))
        assertEquals(ActionOutcome(ActionOutcome.Kind.FAILED, "busy"), ActionOutcome.from(jsonObject("status" to "failed", "error" to "busy")))
        assertEquals("Success", ActionOutcome.from(jsonObject("message" to "Success")).message)
    }

    @Test
    fun `live events`() {
        fun event(name: String, data: Map<String, Any?>) = LiveEvent.of(jsonObject("event" to name, "data" to data))
        val log = assertNotNull(
            event("new_log", mapOf("id" to 9, "frame_id" to 3, "type" to "webhook", "line" to "{\"event\":\"render:done\"}")) as? LiveEvent.NewLog,
        )
        assertEquals("render:done" to "3", log.line.event to log.line.frameId)
        assertEquals(LiveEvent.Rendered("3"), event("frame_rendered", mapOf("frameId" to 3)))
        assertEquals(LiveEvent.DeleteFrame("3"), event("delete_frame", mapOf("id" to 3)))
        assertNull(LiveEvent.of(jsonObject("event" to "pong", "payload" to "ping")))
    }

    @Test
    fun `chat events`() {
        assertEquals(ChatEvent.Started("c", "t"), ChatEvent.of(jsonObject("type" to "chat", "chatId" to "c", "turnId" to "t")))
        assertEquals(ChatEvent.Delta("Hi"), ChatEvent.of(jsonObject("type" to "delta", "text" to "Hi")))
        assertEquals(ChatEvent.Failed("no"), ChatEvent.of(jsonObject("type" to "error", "detail" to "no")))
        assertNull(ChatEvent.of(jsonObject("type" to "ping")))
    }

    /**
     * What Report needs of a chat (docs/ai-chat.md "Reporting a reply"): the
     * stored reply's id, and only of what the AI wrote.
     */
    @Test
    fun `chat replies name the stored message`() {
        assertEquals(
            ChatEvent.Done("Hi.", "42"),
            ChatEvent.of(jsonObject("type" to "done", "tool" to "reply", "reply" to "Hi.", "messageId" to "42")),
        )
        assertEquals(ChatEvent.Done("Hi.", null), ChatEvent.of(jsonObject("type" to "done", "reply" to "Hi.")))
        assertTrue(ChatMessage("assistant", "Hi.", serverId = "42").reportable)
        assertFalse(ChatMessage("assistant", "Hi.").reportable)
        assertFalse(ChatMessage("assistant", "AI chat failed", tool = "error", serverId = "43").reportable)
        assertFalse(ChatMessage("user", "Hello", serverId = "41").reportable)
    }

    @Test
    fun `log lines that are trouble`() {
        fun line(type: String, line: String) = LogLine(jsonObject("type" to type, "line" to line).entries)
        assertTrue(line("stderr", "x").isError)
        assertTrue(line("webhook", """{"event":"ota:failed"}""").isError)
        assertTrue(line("webhook", """{"event":"render","error":"no"}""").isError)
        assertFalse(line("webhook", """{"event":"render:done"}""").isError)
        assertFalse(line("stdout", "{broken").isError)
    }

    /** The words are a copy of the SPA's table: this reads the SPA's source, so the two cannot drift. */
    @Test
    fun `pending command labels match the SPA`() {
        val source = RepoFixtures.text("frontend/src/scenes/workspace/framePendingCommandsLogic.ts")
        val body = source.substringAfter("const commandLabels: Record<string, string> = {").substringBefore("\n}")
        val entry = Regex("""^\s*([a-z_]+):\s*(['"])(.*)\2,?\s*$""", RegexOption.MULTILINE)
        val spa = entry.findAll(body).associate { it.groupValues[1] to it.groupValues[3] }
        assertTrue(spa.size >= 10)
        assertEquals(spa, PendingCommand.labels)
    }

    @Test
    fun `a folder of the frame's files`() {
        val frame = frameOf("id" to 1, "assets_path" to "/srv/assets/")
        assertEquals("photos/a.jpg", relativeAssetPath("/srv/assets/photos/a.jpg", frame))
        assertEquals("", relativeAssetPath("/srv/assets", frame))
        assertEquals("fonts/x.ttf", relativeAssetPath("fonts/x.ttf", frame))
        val answer = jsonObject(
            "assets" to listOf("photos/b10.jpg", "photos/b2.jpg", "photos/trips/rome/1.jpg", "photos/trips/2.jpg", "fonts/x.ttf", "photos")
                .map { mapOf("path" to "/srv/assets/$it", "size" to 5) },
        )
        assertEquals(listOf("trips", "b2.jpg", "b10.jpg"), assetListing(answer, frame, "photos").entries.map { it.name })
        assertEquals(listOf("fonts", "photos"), assetListing(answer, frame, "").entries.map { it.name })
        assertTrue(assetListing(answer, frame, "").entries.all { it.isDir })
    }

    @Test
    fun `scene ids`() {
        assertTrue(SceneIds.same("uploaded/abc", "abc"))
        assertFalse(SceneIds.same(null, null))
        assertTrue(SceneIds.isBuiltIn("system/sceneSwitcher"))
    }

    @Test
    fun `what a scene installed on a backend gets as its picture`() {
        val store = "https://scenes.frameos.net/api/store/scenes/851052e6-6ec7-4f17-b20d-9ab733bea572/image?v=6"
        val bundled = "/api/repositories/system/samples/templates/Analog clock face/image"
        for (url in listOf(store, bundled)) assertEquals(CoverSource.Copy(jsonObject("url" to url)), coverSource(url))
        assertEquals(CoverSource.Copy(jsonObject("template_id" to "42")), coverSource("/api/templates/42/image"))
        assertEquals(CoverSource.Copy(jsonObject("template_id" to "abc")), coverSource("/api/projects/3/templates/abc/image"))
        assertEquals(CoverSource.Upload("/api/cloud/store/drive/image/9"), coverSource("/api/cloud/store/drive/image/9"))
        for (none in listOf(null, "", "./image.jpg")) assertNull(coverSource(none))

        // A split drawing two panels: only the split gets the cover.
        fun draws(vararg ids: String) = ids.map { mapOf("type" to "scene", "data" to mapOf("keyword" to it)) }
        val scenes = listOf(
            jsonObject("id" to "split", "nodes" to draws("left", "right")), jsonObject("id" to "left"), jsonObject("id" to "right"),
            jsonObject("id" to "older", "nodes" to draws("split")),
        )
        assertEquals(listOf("split"), coverTargets(listOf("split", "left", "right"), scenes))
        // A scene already on the frame drawing a new one does not count.
        assertEquals(listOf("split"), coverTargets(listOf("split"), scenes))
        assertEquals(listOf("a", "b"), coverTargets(listOf("a", "b"), emptyList()))
    }

    @Test
    fun `a catalog's own paths`() {
        assertEquals("https://x.example/repo/a/image.jpg", resolveRepositoryUrl("https://x.example/repo/index.json", "./a/image.jpg"))
        assertEquals("/api/y", resolveRepositoryUrl("https://x.example/index.json", "/api/y"))
    }

    @Test
    fun `cloud rows get their own scenes' layouts`() {
        fun scene(id: String, store: String) = InstalledScene(jsonObject("id" to id), storeSceneId = store)
        val installed = listOf(scene("clock", "store-1"), scene("weather", "store-1"), scene("photos", "store-2"), scene("bar", "store-3"))
        val rows = listOf(
            jsonObject("scene_id" to "store-1", "position" to 0, "layouts" to mapOf("clock" to mapOf("sceneId" to "old"))),
            jsonObject("scene_id" to "store-2", "position" to 1, "layouts" to mapOf("photos" to mapOf("sceneId" to "bar"))),
            jsonObject("scene_id" to "store-3", "position" to 2),
        )
        val bar = SceneLayouts.ref("bar")
        val layouts = cloudLayouts(rows, installed, mapOf("clock" to bar, "weather" to bar, "photos" to JsonValue.Null))
        // The last layout gone: null clears the row's. Untouched rows are left out, which the cloud reads as "keep".
        assertEquals(mapOf("store-1" to jsonObject("clock" to bar, "weather" to bar), "store-2" to JsonValue.Null), layouts)
    }

    /** The cloud replaces the whole list: what a row does not say is lost, or kept, by these rules. */
    @Test
    fun `a pushed cloud list keeps what its rows hold`() = runBlocking {
        answer()
        val rows = listOf(
            jsonObject("scene_id" to "a", "scene_version" to 3, "position" to 0, "granted_settings_groups" to listOf("openAI"), "layouts" to mapOf("x" to 1)),
            jsonObject("scene_id" to "new", "event_maps" to mapOf("y" to 2)),
        )
        service(PlaneKind.CLOUD).pushCloudRows(frameOf("id" to "f"), rows, activeSceneId = "x")
        assertEquals(
            jsonObject(
                "scenes" to listOf(
                    mapOf("scene_id" to "a", "scene_version" to 3, "settings_groups" to listOf("openAI")),
                    mapOf("scene_id" to "new", "settings_groups" to emptyList<String>(), "event_maps" to mapOf("y" to 2)),
                ),
                "scene_id" to "x",
            ),
            server.takeRequest().json(),
        )
    }

    @Test
    fun `an ESP32's processor speed is saved without a deploy`() = runBlocking {
        val backend = service(PlaneKind.BACKEND)
        val config = mapOf("cpu_mode" to "auto", "other" to 1)
        answer()
        backend.saveSettings(frameOf("id" to 7, "mode" to "embedded", "device_config" to config), jsonObject("cpu_mode" to "battery").entries)
        assertEquals(jsonObject("device_config" to mapOf("other" to 1, "cpuMode" to "battery")), server.takeRequest().json())
        assertEquals(1, server.requestCount)

        // A Pi takes it in frame.json, with a deploy; one already queued is replaced.
        answer()
        answer(code = 409)
        answer()
        val pi = frameOf("id" to 8, "mode" to "rpios", "last_successful_deploy_at" to "2026-12-01T00:00:00Z")
        backend.saveSettings(pi, jsonObject("cpu_mode" to "battery", "rotate" to 90).entries)
        assertEquals(jsonObject("rotate" to 90, "device_config" to mapOf("cpuMode" to "battery")), server.takeRequest().json())
        assertNull(server.takeRequest().url.queryParameter("force"))
        val forced = server.takeRequest().url
        assertEquals("/api/projects/1/frames/8/fast_deploy", forced.encodedPath)
        assertEquals("true", forced.queryParameter("force"))
    }

    @Test
    fun `the battery history is two weeks of the recent metrics, on both planes`() = runBlocking {
        val now = 1_766_275_200_000L // 2025-12-21T00:00:00Z
        answer("""{"metrics": [{"id": 1, "timestamp": "2025-12-20T10:00:00+00:00", "metrics": {"batteryPercent": 80}}], "reboots": []}""")
        val history = service(PlaneKind.BACKEND).batteryHistory(frameOf("id" to 7), now)
        assertEquals(listOf(BatteryMetric("2025-12-20T10:00:00+00:00", jsonObject("batteryPercent" to 80).entries)), history)
        val backend = server.takeRequest().url
        assertEquals("/api/projects/1/frames/7/metrics/recent", backend.encodedPath)
        assertEquals("1000", backend.queryParameter("limit"))
        assertEquals("2025-12-07T00:00:00Z", backend.queryParameter("since"))

        answer("""{"metrics": []}""")
        assertEquals(emptyList(), service(PlaneKind.CLOUD).batteryHistory(frameOf("id" to "f"), now))
        assertEquals("/api/frames/f/metrics/recent", server.takeRequest().url.encodedPath)
    }

    @Test
    fun `the cloud is sent no empty time zone`() = runBlocking {
        val outcome = service(PlaneKind.CLOUD).saveSettings(frameOf("id" to "f"), jsonObject("timezone" to "").entries)
        assertEquals("Nothing changed.", outcome.message)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `an upload goes in chunks, and a lost one starts over`() = runBlocking {
        val frame = frameOf("id" to 7, "mode" to "embedded")
        val data = ByteArray(600 * 1024) { it.toByte() }
        answer()
        answer(code = 500) // Tried again.
        answer()
        answer()
        val progress = mutableListOf<Double>()
        service(PlaneKind.BACKEND).uploadAsset(frame, "photos", "a.jpg", data) { progress += it }
        val chunks = List(4) { server.takeRequest() }
        assertEquals(listOf("0", "262144", "262144", "524288"), chunks.map { it.url.queryParameter("offset") })
        assertEquals(listOf("0", "0", "0", "1"), chunks.map { it.url.queryParameter("complete") })
        assertEquals(1, chunks.map { it.url.queryParameter("upload_id") }.toSet().size)
        assertEquals(data.size, listOf(chunks[0], chunks[2], chunks[3]).sumOf { it.body!!.size })
        assertEquals(1.0, progress.last())

        // `chunk_gap`, three times over: the whole upload again, under a new id.
        repeat(3) { answer("""{"detail":"chunk_gap"}""", 409) }
        answer()
        service(PlaneKind.BACKEND).uploadAsset(frame, "", "b.jpg", ByteArray(10))
        val ids = List(4) { server.takeRequest().url.queryParameter("upload_id") }
        assertEquals(listOf(3, 1), ids.groupingBy { it }.eachCount().values.toList())

        // Refused for good: once.
        answer("""{"error":"too_large"}""", 413)
        val before = server.requestCount
        assertFailsWith<ApiError> { service(PlaneKind.BACKEND).uploadPhoto("", "c.jpg", ByteArray(10)) }
        assertEquals(before + 1, server.requestCount)
    }

    @Test
    fun `a schedule entry that runs says nothing of disabled`() {
        val event = ScheduleEvent.new("s", hour = 7, minute = 0, weekday = 0)
        assertEquals(true, event.disabled(true).raw["disabled"].bool)
        assertFalse("disabled" in event.disabled(true).disabled(false).raw)
        assertEquals(listOf(8, 30, 1), event.at(hour = 8, minute = 30, weekday = 1).let { listOf(it.hour, it.minute, it.weekday) })
        assertEquals("s", event.at(hour = 8).sceneId)
    }

    @Test
    fun `a loop is one row of the schedule`() {
        fun turn(id: String, at: Int) = ScheduleEvent(jsonObject("id" to id, "loop" to "l", "every" to 20, "at" to at).entries)
        val alone = ScheduleEvent.new("s", hour = 7, minute = 0, weekday = 0)
        val rows = ScheduleEvent.rows(listOf(turn("b", 10), alone, turn("a", 0)))
        assertEquals(listOf(listOf("a", "b"), listOf(alone.id)), rows.map { row -> row.map { it.id } })
        assertEquals(20, rows[0][0].every)
    }

    @Test
    fun `a photo without colors has none`() {
        assertNull(PhotoEntry(jsonObject("path" to "a.jpg", "colors" to null).entries).colors)
        assertNotNull(PhotoEntry(jsonObject("path" to "a.jpg", "colors" to mapOf("exposure" to 1)).entries).colors)
    }

    @Test
    fun `voice permissions and the microphone`() {
        val off = VoicePermissions.of(frameOf("device_config" to mapOf("voice_use_albums" to false)), PlaneKind.BACKEND)
        assertFalse(off.allows(VoicePermissions.Permission.USE_ALBUMS))
        assertTrue(off.allows(VoicePermissions.Permission.USE_SCENES))
        assertEquals(VoicePermissions(), off.with(VoicePermissions.Permission.USE_ALBUMS, true))

        fun board(preset: String) = frameOf("mode" to "embedded", "embedded" to mapOf("hardwarePreset" to preset))
        assertTrue(Microphone.present(board("seeed_reterminal_e1001"), PlaneKind.BACKEND))
        assertTrue(Microphone.present(board("espressif_esp_mosaico"), PlaneKind.BACKEND))
        assertFalse(Microphone.present(board("seeed_reterminal_e1004"), PlaneKind.BACKEND))
        val pulled = frameOf("hardware" to mapOf("hardwarePreset" to "seeed_reterminal_e1001", "micClkPin" to -1))
        assertFalse(Microphone.present(pulled, PlaneKind.CLOUD))
    }

    @Test
    fun `an album plays on a cloud frame`() = runBlocking {
        answer("""{"scene":{"id":"album","name":"Rome"}}""")
        answer("""{"scene":{"id":"store-9"}}""")
        answer()
        service(PlaneKind.CLOUD).installAlbum("Rome", frameOf("id" to "f"), AlbumOptions(seconds = 60.0), activate = true)
        val built = server.takeRequest().json()
        assertEquals(listOf("Rome", "f"), listOf(built["path"].string, built["frame_id"].string))
        assertEquals(60, built["seconds"].int)
        assertEquals("album", server.takeRequest().json()["scenes"].items.single()["id"].string)
        assertEquals(jsonObject("scene_id" to "store-9", "activate" to true), server.takeRequest().json())
    }
}
