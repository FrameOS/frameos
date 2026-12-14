package net.frameos.kit.contracts

import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.array
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonArray
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string

/**
 * A required upgrade stop (docs/upgrade-stops.md): a release nothing of
 * [components] may be updated past without having run it first.
 */
data class UpgradeStop(val version: String, val components: List<String>, val reason: String = "")

/**
 * A port of frontend/src/utils/upgradeStops.ts. Both replay
 * docs/upgrade-stops-fixtures.json (`next`, `merge`, `parse` and the `notice`
 * the app shows before an update), as the backend and the Linux runtime replay
 * its rules. The table is the one the plane serves beside its release listing
 * (`upgrade_stops` on GET /api/frames/firmware), so the app carries none of
 * its own.
 */
object UpgradeStops {
    private val byVersion = Comparator<UpgradeStop> { a, b -> compare(a.version, b.version) }

    /**
     * "v2026.9.3+ced9" → "2026.9.3"; null for anything that is not dotted
     * numbers (a developer's build, "unknown", "").
     */
    fun normalize(value: String?): String? {
        val parts = value?.trim()?.removePrefix("v")?.substringBefore('+')?.split('.') ?: return null
        return parts.map { part ->
            if (part.isEmpty() || !part.all { it in '0'..'9' }) return null
            part.toIntOrNull() ?: return null
        }.joinToString(".")
    }

    /** Both normalized, never null. */
    fun compare(left: String, right: String): Int {
        val a = left.split('.').map { it.toIntOrNull() ?: 0 }
        val b = right.split('.').map { it.toIntOrNull() ?: 0 }
        for (index in 0 until maxOf(a.size, b.size)) {
            val order = a.getOrElse(index) { 0 }.compareTo(b.getOrElse(index) { 0 })
            if (order != 0) return order
        }
        return 0
    }

    /**
     * Both tables in one, by version, oldest first: a version in both gets the
     * components of both and the first's reason (the second's when the first
     * has none).
     */
    fun merge(first: List<UpgradeStop>, second: List<UpgradeStop>): List<UpgradeStop> =
        (first + second).groupBy { it.version }.map { (version, stops) ->
            UpgradeStop(
                version,
                stops.flatMap { it.components }.distinct().sorted(),
                stops.firstOrNull { it.reason.isNotEmpty() }?.reason.orEmpty(),
            )
        }.sortedWith(byVersion)

    /**
     * The stops of an upgrade-stops.json document (or a plane's listing, whose
     * `upgrade_stops` go in as `stops`), normalized and oldest first. What is
     * not a stop is left out, never an error.
     */
    fun parse(document: JsonValue?): List<UpgradeStop> = merge(
        document["stops"].items.mapNotNull { entry ->
            val version = normalize(entry["version"].strictString) ?: return@mapNotNull null
            val components = entry["components"].items.mapNotNull { it.strictString?.ifEmpty { null } }
            if (components.isEmpty()) null else UpgradeStop(version, components, entry["reason"].strictString.orEmpty())
        },
        emptyList(),
    )

    /**
     * The stops of [component] strictly between [current] and [target], oldest
     * first. None when either is no release number, or it is no upgrade.
     */
    fun between(current: String?, target: String?, component: String, stops: List<UpgradeStop>): List<UpgradeStop> {
        val from = normalize(current) ?: return emptyList()
        val to = normalize(target) ?: return emptyList()
        return merge(stops, emptyList()).filter {
            component in it.components && compare(from, it.version) < 0 && compare(it.version, to) < 0
        }
    }

    /**
     * The release to install next on the way from [current] to [target]: the
     * oldest stop between them, else [target] itself, as given.
     */
    fun next(current: String?, target: String, component: String, stops: List<UpgradeStop>): String =
        between(current, target, component, stops).firstOrNull()?.version ?: target

    /**
     * What the app says before an update that lands on a stop, or null when
     * the update goes straight to [target]. The SPA's upgradeStopNotice, word
     * for word (the corpus's `notice` cases).
     */
    fun notice(current: String?, target: String?, component: String, stops: List<UpgradeStop>): String? {
        val ahead = between(current, target, component, stops)
        val first = ahead.firstOrNull() ?: return null
        val to = normalize(target)
        val more = ahead.size - 1
        val rest = when (more) {
            0 -> " Update again once it runs to get $to."
            1 -> " 1 more required release follows before $to."
            else -> " $more more required releases follow before $to."
        }
        val reason = first.reason.trim()
        val why = if (reason.isEmpty()) "" else " $reason" + if (reason.last() in ".!?") "" else "."
        return "This update installs FrameOS ${first.version} first: it has to run before anything newer.$why$rest"
    }

    /** The component a frame's update belongs to: an ESP32's firmware or a Linux frame's runtime. */
    fun component(isEmbedded: Boolean): String = if (isEmbedded) "esp32" else "linux"
}

/**
 * GET /api/frames/firmware, as the app reads it: the newest release (its tag,
 * "v2027.2.1") and the required upgrade stops beside it.
 */
data class ReleaseListing(val release: String?, val upgradeStops: List<UpgradeStop>) {
    constructor(answer: JsonValue) : this(
        answer["release"].string,
        UpgradeStops.parse(jsonObject("stops" to (answer["upgrade_stops"].array ?: jsonArray()))),
    )
}
