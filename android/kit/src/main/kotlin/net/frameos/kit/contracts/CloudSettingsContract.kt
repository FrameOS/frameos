package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.bool
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.items
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.obj
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

/**
 * The settings a cloud-managed frame takes over `set_settings`
 * (docs/cloud-frames-contract.json `settings`, generated into
 * cloud-frames-contract.json). The cloud refuses a whole push with one key the
 * frame's profile or firmware does not know, so the app offers only what
 * [keys] allows, the way the SPA's cloudFrameSettings.ts does.
 */
class CloudSettingsContract internal constructor(source: JsonValue) {
    class Entry internal constructor(value: JsonValue) {
        val since: String? = value["since"].string
        val restart: Boolean = value["restart"].bool == true
        val companion: String? = value["companion"].string

        /** A profile's own rule, where it differs (the ESP32's shorter button map). */
        val rule: JsonValue? = value["rule"].nonNull
    }

    val profiles: Map<String, Map<String, Entry>> =
        source["profiles"].obj.orEmpty().mapValues { (_, keys) -> keys.obj.orEmpty().mapValues { Entry(it.value) } }
    private val rules: Map<String, JsonValue> = source["rules"].obj.orEmpty()

    /** The verbs each profile's device serves (the contract's `verbs`). */
    val verbs: Map<String, Set<String>> =
        source["verbs"].obj.orEmpty().mapValues { (_, list) -> list.items.mapNotNull { it.string }.toSet() }

    /**
     * The keys this frame's firmware takes (the SPA's keysForVersion): every
     * ungated key, plus each gated batch the reported version reaches.
     * Companion keys ride only next to their key, so they are left out.
     */
    fun keys(frame: Frame): Set<String> = keys(profile(frame), frame.frameosVersion)

    fun keys(profile: String, frameosVersion: String?): Set<String> =
        profiles[profile].orEmpty().filterValues { entry ->
            entry.companion == null && (entry.since == null || supports(entry.since, frameosVersion))
        }.keys

    /** The firmware version a profile's key needs, or null when ungated. */
    fun since(key: String, profile: String): String? = profiles[profile]?.get(key)?.since

    fun restarts(key: String, frame: Frame): Boolean = profiles[profile(frame)]?.get(key)?.restart == true

    /**
     * Whether the frame's profile takes [key] at all, on any firmware. One it
     * does not is never offered: no update would bring it.
     */
    fun takes(key: String, frame: Frame): Boolean = profiles[profile(frame)]?.containsKey(key) == true

    /**
     * Whether the frame's device serves [verb] (the cloud's
     * contractProfileServes). A verb the table does not list for anybody is
     * nobody's to refuse here.
     */
    fun serves(verb: String, frame: Frame): Boolean =
        verbs.values.none { verb in it } || verbs[profile(frame)]?.contains(verb) == true

    /** The enum a key takes (`rotate`: 0/90/180/270, `scaling_mode`: ...). */
    fun options(key: String): List<JsonValue> = rules[key]["enum"].items

    /** The most items a list setting takes on this profile. */
    fun maxItems(key: String, profile: String): Int? = (profiles[profile]?.get(key)?.rule ?: rules[key])["maxItems"].int

    fun range(key: String): ClosedFloatingPointRange<Double>? {
        val min = rules[key]["min"].double ?: return null
        val max = rules[key]["max"].double ?: return null
        return min..max
    }

    companion object {
        val shared: CloudSettingsContract by lazy { CloudSettingsContract(Contracts.load("cloud-frames-contract.json")) }

        /**
         * `pico` for a Pico the cloud holds (`hardware.platform` starts with
         * pico: the thin profile, a handful of settings and verbs), `esp32`
         * for an ESP32 (`hardware.platform` starts with esp32), else `linux`
         * (the cloud's frameContractProfile). A backend's Pico reports no
         * hardware and keeps the reading it had: its backend validates what
         * it takes.
         */
        fun profile(frame: Frame): String = when {
            frame.hardware["platform"].string.orEmpty().lowercase().startsWith("pico") -> "pico"
            frame.isEmbedded -> "esp32"
            else -> "linux"
        }

        /**
         * The SPA's cloudFrameSupportsSettingsFrom: no version → no gated
         * keys; a version that does not parse → assume a development build.
         */
        fun supports(minVersion: String, frameosVersion: String?): Boolean {
            val version = frameosVersion?.trim().orEmpty()
            if (version.isEmpty()) return false
            val reported = parse(version) ?: return true
            return compareValuesBy(reported, parse(minVersion) ?: Triple(0, 0, 0), { it.first }, { it.second }, { it.third }) >= 0
        }

        private val versionShape = Regex("""^v?(\d+)\.(\d+)\.(\d+)""")

        private fun parse(version: String): Triple<Int, Int, Int>? {
            val (major, minor, patch) = versionShape.find(version.trim())?.destructured ?: return null
            return Triple(major.toIntOrNull() ?: return null, minor.toIntOrNull() ?: return null, patch.toIntOrNull() ?: return null)
        }
    }
}
