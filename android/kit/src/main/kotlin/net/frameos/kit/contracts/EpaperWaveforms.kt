package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.obj
import net.frameos.kit.core.string

/**
 * One of the experimental e-paper waveforms (docs/epaper-waveforms.md), as
 * the generated table has it (epaper-waveforms.json, from
 * docs/epaper-waveforms.json). A picked one has options
 * (docs/epaper-waveforms.md "Options"), kept as text, `name=value` pairs a
 * space apart: the frame alone reads that text, so nothing here parses it.
 */
data class EpaperWaveform(
    val id: String,
    val code: Int,
    val title: String,
    val summary: String,
    val panels: List<String>,
    /** The panels that run it where nobody chose a waveform. */
    val defaultPanels: List<String>,
    val stockEvery: Int,
    /** The options this waveform has, each with its own value. */
    val options: Map<String, Int>,
    /** The same as a frame keeps them: what the options field shows while nothing is set. */
    val optionsText: String,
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
                defaultPanels = value["defaultPanels"].items.mapNotNull { it.string },
                stockEvery = value["stockEvery"].int ?: 0,
                options = value["options"].obj.orEmpty().mapValues { it.value.int ?: 0 },
                optionsText = value["optionsText"].string.orEmpty(),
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
 * One option of the experimental waveforms: its name in the options text,
 * what it is, and the least and most a frame takes for it.
 */
data class EpaperWaveformOption(
    val name: String,
    val title: String,
    val unit: String,
    val summary: String,
    val min: Int,
    val max: Int,
) {
    /** "<name>: <title>, <min> to <max> <unit>. <summary>" */
    val helpLine: String get() = "$name: $title, $min to $max $unit. $summary"

    internal companion object {
        fun of(value: JsonValue) = EpaperWaveformOption(
            name = value["name"].string.orEmpty(),
            title = value["title"].string.orEmpty(),
            unit = value["unit"].string.orEmpty(),
            summary = value["summary"].string.orEmpty(),
            min = value["min"].int ?: 0,
            max = value["max"].int ?: 0,
        )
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

    /** What every place that offers a waveform says of all but the panel's own. */
    val risk: String by lazy { table["risk"].string.orEmpty() }

    /** The most characters the options text holds. */
    val optionsMax: Int by lazy { table["optionsMax"].int ?: 0 }

    /** Every option there is, in the table's order. */
    val options: List<EpaperWaveformOption> by lazy { table["options"].items.map(EpaperWaveformOption::of) }

    /** The options a waveform has, in the table's order. */
    fun optionsOf(wave: EpaperWaveform): List<EpaperWaveformOption> = options.filter { it.name in wave.options }

    /** The help under the options field: a line for each option the waveform has. */
    fun optionsHelp(wave: EpaperWaveform): String = optionsOf(wave).joinToString("\n") { it.helpLine }

    /** The options while they are typed: any text, held to [optionsMax] characters. */
    fun optionsInput(typed: String): String = typed.take(optionsMax)

    /**
     * The options as they are kept and sent: trimmed and held to [optionsMax]
     * characters, "" for the waveform's own values.
     */
    fun optionsText(text: String?): String = optionsInput(text.orEmpty().trim()).trim()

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

    /** The waveform a panel runs where nobody chose one, its own on most. */
    fun defaultFor(names: List<String?>): EpaperWaveform {
        val panels = names.map(::panelOfDevice).toSet()
        return all.firstOrNull { wave -> wave.defaultPanels.any { it in panels } } ?: waveform(null)
    }

    /** The waveform of an id, the panel's own for one the table does not know. */
    fun waveform(id: String?): EpaperWaveform =
        all.firstOrNull { it.id == id } ?: all.firstOrNull { it.id == table["default"].string } ?: all[0]
}
