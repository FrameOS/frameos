package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.frameOf
import net.frameos.kit.serviceOf
import net.frameos.kit.services.EpaperWaveformChoice
import net.frameos.kit.services.epaperWaveform
import net.frameos.kit.services.epaperWaveformChoice
import net.frameos.kit.services.epaperWaveformOptions
import net.frameos.kit.services.settingsBody

/**
 * The experimental e-paper waveforms (docs/epaper-waveforms.md): the
 * generated table decodes, matches the source JSON, and a panel offers only
 * the waveforms written for it (the SPA's utils/epaperWaveform.ts, the iOS
 * app's EpaperWaveformTests). A picked one's options are text the frame alone
 * reads: kept beside the waveform, trimmed and held to their length.
 */
class EpaperWaveformsTest {
    private val wave = EpaperWaveforms.all.first { !it.isStock }

    @Test
    fun `the table is the docs`() {
        val ids = RepoFixtures.json("docs/epaper-waveforms.json")["waveforms"].items.map { it["id"].string }
        assertEquals(ids, EpaperWaveforms.all.map { it.id })
        assertTrue(EpaperWaveforms.all.first().isStock)
    }

    @Test
    fun `a panel offers what is written for it`() {
        val panel = wave.panels[0]
        val offered = EpaperWaveforms.offeredBy(listOf("waveshare.$panel", null))
        assertTrue(offered.first().isStock)
        assertTrue(wave in offered)
        assertEquals(listOf("stock"), EpaperWaveforms.offeredBy(listOf("waveshare.EPD_none", "framebuffer")).map { it.id })
        assertTrue(wave in EpaperWaveforms.offeredBy(listOf(null, panel)))
    }

    @Test
    fun `an unknown id is the stock one`() {
        assertTrue(EpaperWaveforms.waveform("nonsense").isStock)
        assertTrue(EpaperWaveforms.waveform(null).isStock)
        assertEquals(wave, EpaperWaveforms.waveform(wave.id))
        assertTrue(wave.credit.url in wave.creditLine)
        assertTrue(wave.credit.license in wave.creditLine)
        assertTrue(wave.credit.authorUrl.startsWith("https://github.com/"))
    }

    @Test
    fun `a panel with a default of its own runs it until somebody chooses`() {
        assertEquals("grey-partial", EpaperWaveforms.defaultFor(listOf("waveshare.EPD_3in97_SSD2677", null)).id)
        assertTrue(EpaperWaveforms.defaultFor(listOf("waveshare.EPD_3in97", null)).isStock)
        val device = "waveshare.EPD_3in97_SSD2677"
        val unset = frameOf("device" to device)
        val stock = frameOf("device" to device, "device_config" to mapOf("epaperWaveform" to "stock"))
        assertEquals("grey-partial", serviceOf(PlaneKind.BACKEND).epaperWaveform(unset))
        assertEquals("stock", serviceOf(PlaneKind.BACKEND).epaperWaveform(stock))
        assertEquals("stock", serviceOf(PlaneKind.CLOUD).epaperWaveform(unset))
    }

    @Test
    fun `the table has the risk and the options`() {
        val doc = RepoFixtures.json("docs/epaper-waveforms.json")
        assertEquals(doc["risk"].string, EpaperWaveforms.risk)
        assertTrue(EpaperWaveforms.risk.isNotEmpty())
        assertEquals(doc["options"].items.map { it["name"].string }, EpaperWaveforms.options.map { it.name })
        assertTrue(EpaperWaveforms.options.all { it.min <= it.max && it.title.isNotEmpty() && it.summary.isNotEmpty() })
        // As long as the contract lets the setting be.
        val rule = RepoFixtures.json("docs/cloud-frames-contract.json")["settings"]["epaper_waveform_options"]["rule"]
        assertEquals(rule["maxLen"].int, EpaperWaveforms.optionsMax)

        for (source in doc["waveforms"].items) {
            val each = EpaperWaveforms.waveform(source["id"].string)
            val own = EpaperWaveforms.optionsOf(each)
            assertEquals(source["options"].obj.orEmpty().mapValues { it.value.int }, each.options, each.id)
            // The options it has, in the table's order, each within its bounds.
            assertEquals(EpaperWaveforms.options.filter { it.name in each.options }, own, each.id)
            assertTrue(own.all { each.options.getValue(it.name) in it.min..it.max }, each.id)
            // As text: what the options field shows while nothing is set.
            assertTrue(own.all { "${it.name}=${each.options[it.name]}" in each.optionsText }, each.id)
            assertEquals(each.optionsText, EpaperWaveforms.optionsText(each.optionsText), each.id)
            assertEquals(each.isStock, each.optionsText.isEmpty(), each.id)
            // The help: a line for each, with its name, its range and what it does.
            val help = EpaperWaveforms.optionsHelp(each)
            assertEquals(own.map { it.helpLine }, help.lines().filter { it.isNotEmpty() }, each.id)
            assertTrue(own.all { it.helpLine.startsWith("${it.name}: ${it.title}, ${it.min} to ${it.max} ${it.unit}. ") }, each.id)
        }
        assertTrue(EpaperWaveforms.optionsOf(wave).isNotEmpty())
    }

    @Test
    fun `the options are text the frame reads`() {
        assertEquals("", EpaperWaveforms.optionsText(null))
        assertEquals("", EpaperWaveforms.optionsText("  \n"))
        assertEquals("stock_every=100 stock_quiet_ms=1000", EpaperWaveforms.optionsText("  stock_every=100 stock_quiet_ms=1000 \n"))
        // Nothing is parsed or checked here: a name the frame does not know is its to pass over.
        assertEquals("nonsense=1, x", EpaperWaveforms.optionsText("nonsense=1, x"))
        assertEquals(EpaperWaveforms.optionsMax, EpaperWaveforms.optionsText("x".repeat(200)).length)
        assertEquals("a=1", EpaperWaveforms.optionsText("a=1" + " ".repeat(200) + "b=2"))
        // While it is typed only the length is held: a space before the next pair stays.
        assertEquals("a=1 ", EpaperWaveforms.optionsInput("a=1 "))
        assertEquals(EpaperWaveforms.optionsMax, EpaperWaveforms.optionsInput(" ".repeat(200)).length)
    }

    @Test
    fun `the settings offer it where the panel does`() {
        val panel = wave.panels[0]
        val backend = serviceOf(PlaneKind.BACKEND)
        assertNull(backend.epaperWaveformChoice(frameOf("device" to "waveshare.EPD_none")))
        val pi = frameOf("device" to "waveshare.$panel", "device_config" to mapOf("epaperWaveform" to wave.id))
        val choice = assertNotNull(backend.epaperWaveformChoice(pi))
        assertEquals(wave.id, backend.epaperWaveform(pi))
        assertTrue("next deploy" in choice.appliedNote)
        // A picked one says its warning and whose work it is; stock says what the field is.
        assertTrue(wave.warning in choice.text(wave.id) && wave.creditLine in choice.text(wave.id))
        assertTrue(choice.text("stock").startsWith(EpaperWaveformChoice.EXPLANATION))

        // The cloud: by the panel the board reports, gated on its firmware.
        val cloud = serviceOf(PlaneKind.CLOUD)
        val since = assertNotNull(CloudSettingsContract.shared.since("epaper_waveform", "esp32"))
        val board = mapOf("platform" to "esp32-s3", "panel" to panel, "epaperWaveform" to wave.id)
        val old = frameOf("mode" to "embedded", "frameos_version" to "2026.12.0", "hardware" to board)
        assertTrue(since in assertNotNull(assertNotNull(cloud.epaperWaveformChoice(old)).disabledReason))
        val new = frameOf("mode" to "embedded", "frameos_version" to since, "hardware" to board)
        assertNull(assertNotNull(cloud.epaperWaveformChoice(new)).disabledReason)
        assertEquals(wave.id, cloud.epaperWaveform(new))
        assertEquals("stock", cloud.epaperWaveform(frameOf("hardware" to mapOf("epaperWaveform" to "nonsense"))))
        assertNull(cloud.epaperWaveformChoice(frameOf("device" to "waveshare.$panel", "hardware" to mapOf("platform" to "virtual"))))
    }

    @Test
    fun `a backend keeps the options beside the waveform`() {
        val backend = serviceOf(PlaneKind.BACKEND)
        val device = "waveshare.${wave.panels[0]}"
        val pi = frameOf(
            "device" to device,
            "device_config" to mapOf("epaperWaveform" to wave.id, "epaperWaveformOptions" to " stock_every=100 ", "other" to 1),
        )
        assertEquals("stock_every=100", backend.epaperWaveformOptions(pi))
        // What a USB provisioning wrote, and a frame nothing was set on.
        val provisioned = frameOf("device_config" to mapOf("epaperWaveform" to wave.id, "epaper_waveform_options" to "stock_every=50"))
        assertEquals("stock_every=50", backend.epaperWaveformOptions(provisioned))
        assertEquals("", backend.epaperWaveformOptions(frameOf("device" to device)))
        assertEquals("", backend.epaperWaveformOptions(frameOf("device_config" to mapOf("epaperWaveformOptions" to 7))))

        // Saved into device_config, trimmed, in the save the waveform goes in.
        assertEquals(
            jsonObject("device_config" to mapOf("epaperWaveform" to wave.id, "epaperWaveformOptions" to "stock_every=20", "other" to 1)).entries,
            backend.settingsBody(pi, jsonObject("epaper_waveform_options" to "  stock_every=20 ").entries),
        )
        assertEquals(
            jsonObject("rotate" to 90, "device_config" to mapOf("epaperWaveform" to wave.id, "epaperWaveformOptions" to "")).entries,
            backend.settingsBody(provisioned, jsonObject("rotate" to 90, "epaper_waveform" to wave.id, "epaper_waveform_options" to "").entries),
        )
        // The panel's own waveform has none: what is stored stays as it is.
        assertEquals(
            jsonObject("device_config" to mapOf("epaperWaveform" to "stock", "epaperWaveformOptions" to " stock_every=100 ", "other" to 1)).entries,
            backend.settingsBody(pi, jsonObject("epaper_waveform" to "stock", "epaper_waveform_options" to "stock_every=20").entries),
        )
        assertNull(backend.settingsBody(frameOf("device" to device), jsonObject("epaper_waveform_options" to "stock_every=20").entries))
    }

    @Test
    fun `the cloud keeps the options beside the waveform`() {
        val cloud = serviceOf(PlaneKind.CLOUD)
        val contract = CloudSettingsContract.shared
        // They came with the waveform: where the frame takes one it takes the other.
        for (profile in listOf("esp32", "linux")) {
            assertEquals(assertNotNull(contract.since("epaper_waveform", profile)), contract.since("epaper_waveform_options", profile))
        }
        val reported = mapOf("platform" to "esp32-s3", "epaperWaveform" to wave.id, "epaperWaveformOptions" to "stock_every=50")
        val board = frameOf("id" to "f", "mode" to "embedded", "hardware" to reported)
        // The owner's setting, else what the frame reports; one set to nothing is set.
        assertEquals("stock_every=50", cloud.epaperWaveformOptions(board))
        assertEquals("stock_every=100", cloud.epaperWaveformOptions(frameOf("epaper_waveform_options" to " stock_every=100", "hardware" to reported)))
        assertEquals("", cloud.epaperWaveformOptions(frameOf("epaper_waveform_options" to "", "hardware" to reported)))
        assertEquals("", cloud.epaperWaveformOptions(frameOf("id" to "f")))

        assertEquals(
            jsonObject("settings" to mapOf("epaper_waveform_options" to "stock_every=20")).entries,
            cloud.settingsBody(board, jsonObject("epaper_waveform_options" to " stock_every=20\n").entries),
        )
        assertEquals(
            jsonObject("settings" to mapOf("epaper_waveform" to wave.id, "epaper_waveform_options" to "x".repeat(EpaperWaveforms.optionsMax))).entries,
            cloud.settingsBody(frameOf("id" to "f"), jsonObject("epaper_waveform" to wave.id, "epaper_waveform_options" to "x".repeat(200)).entries),
        )
        // The panel's own waveform has none: what is stored stays as it is.
        assertEquals(
            jsonObject("settings" to mapOf("epaper_waveform" to "stock")).entries,
            cloud.settingsBody(board, jsonObject("epaper_waveform" to "stock", "epaper_waveform_options" to "stock_every=20").entries),
        )
        assertNull(cloud.settingsBody(frameOf("id" to "f"), jsonObject("epaper_waveform_options" to "stock_every=20").entries))
    }
}
