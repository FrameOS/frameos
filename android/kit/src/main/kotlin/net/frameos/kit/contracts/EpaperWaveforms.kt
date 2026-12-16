package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.string

/**
 * One of the experimental e-paper waveforms (docs/epaper-waveforms.md), as
 * the generated table has it (epaper-waveforms.json, from
 * docs/epaper-waveforms.json).
 */
data class EpaperWaveform(
    val id: String,
    val code: Int,
    val title: String,
    val summary: String,
    val panels: List<String>,
    val stockEvery: Int,
    val warning: String,
    val credit: Credit,
) {
    data class Credit(
        val work: String,
        val author: String,
        /** The author's GitHub. */
        val authorUrl: String,
        val url: String,
        val license: String,
    )

    /** The panel's own waveform, the one every frame has. */
    val isStock: Boolean get() = code == 0

    /** "From <work> by <author> (<license>): <url>." */
    val creditLine: String get() = "From ${credit.work} by ${credit.author} (${credit.license}): ${credit.url}."

    internal companion object {
        fun of(value: JsonValue): EpaperWaveform {
            val credit = value["credit"]
            return EpaperWaveform(
                id = value["id"].string.orEmpty(),
                code = value["code"].int ?: 0,
                title = value["title"].string.orEmpty(),
                summary = value["summary"].string.orEmpty(),
                panels = value["panels"].items.mapNotNull { it.string },
                stockEvery = value["stockEvery"].int ?: 0,
                warning = value["warning"].string.orEmpty(),
                credit = Credit(
                    work = credit["work"].string.orEmpty(),
                    author = credit["author"].string.orEmpty(),
                    authorUrl = credit["authorUrl"].string.orEmpty(),
                    url = credit["url"].string.orEmpty(),
                    license = credit["license"].string.orEmpty(),
                ),
            )
        }
    }
}

/**
 * The table of them. A port of frontend/src/utils/epaperWaveform.ts, as the
 * iOS app's Contracts/EpaperWaveforms.swift is: which waveforms a frame's
 * panel offers, and the credit a picked one says.
 */
object EpaperWaveforms {
    private val table: JsonValue by lazy { Contracts.load("epaper-waveforms.json") }

    val all: List<EpaperWaveform> by lazy { table["waveforms"].items.map(EpaperWaveform::of) }

    /** The driver's name from a frame's `device` ("waveshare.EPD_4in26") or an ESP32's panel. */
    fun panelOfDevice(device: String?): String = device.orEmpty().substringAfterLast('.')

    /**
     * The waveforms a panel offers, its own first: a Pi's `device` and an
     * ESP32's reported `panel` are both tried.
     */
    fun offeredBy(names: List<String?>): List<EpaperWaveform> {
        val panels = names.map(::panelOfDevice).filter { it.isNotEmpty() }.toSet()
        return all.filter { wave -> wave.isStock || wave.panels.any { it in panels } }
    }

    /** The waveform of an id, the panel's own for one the table does not know. */
    fun waveform(id: String?): EpaperWaveform =
        all.firstOrNull { it.id == id } ?: all.firstOrNull { it.id == table["default"].string } ?: all[0]
}
