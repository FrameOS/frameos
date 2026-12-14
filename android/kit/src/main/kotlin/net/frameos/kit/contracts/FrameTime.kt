package net.frameos.kit.contracts

import java.time.DateTimeException
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import kotlin.math.floor
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.strictNumber
import net.frameos.kit.core.strictString

/**
 * The frame timestamps both planes send, and the SPA's words for them
 * (frontend/src/decorators/frame.tsx: parseFrameTimestamp,
 * formatFrameRelativeTime, formatFrameDuration, formatFrameRelativeFuture).
 * Times are milliseconds since the epoch, as in the SPA, so the fixture
 * corpus (docs/frame-status-fixtures.json) reads the same on both sides.
 */
object FrameTime {
    // Date, time, a fraction of any length, a zone with or without its colon.
    private val shape = Regex(
        """(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(\.\d+)?)?)?([Zz]|[+-]\d{2}:?\d{2})?""",
    )

    /**
     * An ISO timestamp with or without a zone (a backend row written by
     * Python's isoformat() has none: it is UTC), or epoch milliseconds. null
     * when it does not parse (the SPA's NaN).
     */
    fun parse(value: JsonValue?): Double? = value.strictNumber ?: parse(value.strictString)

    fun parse(text: String?): Double? {
        val parts = shape.matchEntire(text?.trim() ?: return null)?.groupValues ?: return null
        fun number(index: Int) = parts[index].ifEmpty { "0" }.toInt()
        val seconds = try {
            LocalDateTime.of(number(1), number(2), number(3), number(4), number(5), number(6)).toEpochSecond(ZoneOffset.UTC)
        } catch (_: DateTimeException) {
            return null
        }
        val zone = parts[8].replace(":", "")
        val zoneSeconds = if (zone.length == 5) {
            (if (zone[0] == '-') -1 else 1) * (zone.substring(1, 3).toInt() * 3600 + zone.substring(3).toInt() * 60)
        } else {
            0
        }
        return (seconds - zoneSeconds) * 1000.0 + (parts[7].ifEmpty { ".0" }.toDouble() * 1000)
    }

    fun nowMs(): Double = System.currentTimeMillis().toDouble()

    private fun ago(value: Int, unit: String) = "$value $unit${if (value == 1) "" else "s"} ago"

    /** "just now", "5 minutes ago", "1 day ago". */
    fun relative(time: Double?, now: Double = nowMs()): String? {
        if (time == null) return null
        val seconds = maxOf(0, jsRound((now - time) / 1000))
        if (seconds < 45) return "just now"
        if (seconds < 90) return "1 minute ago"
        val minutes = jsRound(seconds / 60.0)
        if (minutes < 60) return ago(minutes, "minute")
        if (minutes < 90) return "1 hour ago"
        val hours = jsRound(minutes / 60.0)
        if (hours < 24) return ago(hours, "hour")
        if (hours < 36) return "1 day ago"
        return ago(jsRound(hours / 24.0), "day")
    }

    fun relative(timestamp: String?, now: Double = nowMs()): String? = relative(parse(timestamp), now)

    /** "5 min", "2 h 10 min", "3 d 4 h". */
    fun duration(ms: Double): String {
        val totalMinutes = jsRound(maxOf(0.0, ms) / 60000)
        if (totalMinutes < 1) return "under a minute"
        if (totalMinutes < 60) return "$totalMinutes min"
        val hours = totalMinutes / 60
        val minutes = totalMinutes % 60
        if (hours < 24) return if (minutes > 0) "$hours h $minutes min" else "$hours h"
        val days = hours / 24
        val remainingHours = hours % 24
        return if (remainingHours > 0) "$days d $remainingHours h" else "$days day${if (days == 1) "" else "s"}"
    }

    /** "in 5 min" / "any moment now"; [approx] prefixes the duration. */
    fun relativeFuture(time: Double, now: Double = nowMs(), approx: String = ""): String {
        val ms = time - now
        return if (ms < 45_000) "any moment now" else "in $approx${duration(ms)}"
    }

    /** JavaScript's Math.round: halves round up (towards +∞), not away from zero. */
    internal fun jsRound(value: Double): Int = floor(value + 0.5).toInt()

    /** An ISO timestamp for a time in ms (used by the fixture runner and logs). */
    fun iso(ms: Double): String = Instant.ofEpochMilli(ms.toLong()).toString()
}
