package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.string
import net.frameos.kit.frameOf
import net.frameos.kit.serviceOf
import net.frameos.kit.services.EpaperWaveformChoice
import net.frameos.kit.services.epaperWaveform
import net.frameos.kit.services.epaperWaveformChoice

/**
 * The experimental e-paper waveforms (docs/epaper-waveforms.md): the
 * generated table decodes, matches the source JSON, and a panel offers only
 * the waveforms written for it (the SPA's utils/epaperWaveform.ts, the iOS
 * app's EpaperWaveformTests).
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
}
