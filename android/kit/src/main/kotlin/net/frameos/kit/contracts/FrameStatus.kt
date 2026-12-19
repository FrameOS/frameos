package net.frameos.kit.contracts

import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.double
import net.frameos.kit.core.get
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.strictNumber
import net.frameos.kit.core.strictString
import net.frameos.kit.models.Frame

/**
 * The frames list's words for a frame: "online", "asleep · wakes in 5 min",
 * "updating firmware 42%", "last seen 3 minutes ago". A port of the SPA's
 * decorators (frontend/src/decorators/frame.tsx), pinned to it by
 * docs/frame-status-fixtures.json, which both replay. Change one, change the
 * other and the corpus.
 */
object FrameStatus {
    /** A wake is a cold boot, so the socket lands a good minute after the timer. */
    private const val CHECKIN_GRACE_MS = 2 * 60 * 1000.0

    /** The firmware's own "a cell is present" threshold (FOS_BATTERY_PRESENT_MV). */
    private const val BATTERY_PRESENT_MILLIVOLTS = 2500.0

    val statusesWithSpinner = setOf("deploying", "preparing", "rendering", "restarting", "starting")

    /** How long a board on its display's power counts as asleep with it: the firmware's longest sleep. */
    private const val DISPLAY_SLEEP_MAX_MS = 7 * 86400 * 1000.0

    /**
     * [wakeAt] null: a board on its display's power, back when the display
     * wakes (reason "display"), which nothing announces; never overdue.
     */
    data class Checkin(
        val kind: Kind, val wakeAt: Double?, val renderAt: Double?, val announced: Boolean, val reason: String?,
    ) {
        enum class Kind { SLEEPING, OVERDUE }
    }

    private fun estimatedCheckinPeriodSeconds(frame: Frame): Double? {
        fun setting(camel: String, snake: String) = frame[snake].nonNull ?: frame.deviceConfigValue(camel, snake).nonNull
        val metrics = frame.lastMetrics
        val onBattery = metrics["onBattery"].strictBool
            ?: ((metrics["batteryMillivolts"].strictNumber ?: 0.0) >= BATTERY_PRESENT_MILLIVOLTS)
        val sleeps = setting("deepSleep", "deep_sleep").strictBool == true ||
            (setting("deepSleepOnBattery", "deep_sleep_on_battery").strictBool == true && onBattery)
        if (!sleeps) return null
        val wakeCheck = setting("wakeCheckSeconds", "wake_check_seconds").double ?: 0.0
        // The firmware's pass when the scene says nothing; a frame has no
        // interval of its own (an `interval` a row still holds is ignored).
        val interval = 300.0
        return (if (wakeCheck >= 60 && wakeCheck < interval) wakeCheck else interval).coerceIn(60.0, 7 * 86400.0)
    }

    /**
     * The SPA's frameRunsOnDisplayPower: a USB disk board (docs/usb-disk.md),
     * which its display's USB port powers only while the display is awake.
     */
    fun runsOnDisplayPower(frame: Frame): Boolean =
        frame.hardware["panel"].strictString == "USB_DISK" ||
            frame["embedded"]["lastBoot"]["panel"].strictString == "USB_DISK"

    fun checkin(frame: Frame, now: Double = FrameTime.nowMs()): Checkin? {
        if (frame.connected == true || frame.activeConnections > 0) return null
        fun kind(overdue: Boolean) = if (overdue) Checkin.Kind.OVERDUE else Checkin.Kind.SLEEPING
        FrameTime.parse(frame.nextWakeAt)?.let { wakeAt ->
            return Checkin(
                kind = kind(now > wakeAt + CHECKIN_GRACE_MS),
                wakeAt = wakeAt,
                renderAt = FrameTime.parse(frame.nextRenderAt)?.takeIf { it > wakeAt + 60_000 },
                announced = true,
                reason = frame.sleepReason,
            )
        }
        if (runsOnDisplayPower(frame)) {
            val lastSeenAt = FrameTime.parse(frame.activityTimestamp) ?: return null
            if (now - lastSeenAt > DISPLAY_SLEEP_MAX_MS) return null
            return Checkin(Checkin.Kind.SLEEPING, wakeAt = null, renderAt = null, announced = false, reason = "display")
        }
        val period = estimatedCheckinPeriodSeconds(frame) ?: return null
        val wakeAt = (FrameTime.parse(frame.activityTimestamp) ?: return null) + period * 1000
        val graceMs = CHECKIN_GRACE_MS + period * 1000 / 2
        return Checkin(kind(now > wakeAt + graceMs), wakeAt, renderAt = null, announced = false, reason = null)
    }

    fun checkinDescription(frame: Frame, now: Double = FrameTime.nowMs()): String? {
        val checkin = checkin(frame, now) ?: return null
        val lastSeen = FrameTime.relative(frame.activityTimestamp, now)?.let { " · last seen $it" }.orEmpty()
        // On its display's power: back when the display wakes, which may be days.
        val wakeAt = checkin.wakeAt ?: return "asleep with its display$lastSeen"
        val approx = if (checkin.announced) "" else "~"
        if (checkin.kind == Checkin.Kind.SLEEPING) {
            val wakes = FrameTime.relativeFuture(wakeAt, now, approx)
            // A board without PSRAM, awake and pulling its pictures: the
            // socket is a check-in after each one.
            if (checkin.reason == "checkin") return "next check-in $wakes"
            val renders = checkin.renderAt?.let { " · renders ${FrameTime.relativeFuture(it, now)}" }.orEmpty()
            return "asleep · wakes $wakes$renders"
        }
        return "overdue · expected $approx${FrameTime.relative(wakeAt, now).orEmpty()}$lastSeen"
    }

    fun isStale(frame: Frame, now: Double = FrameTime.nowMs()): Boolean {
        if (checkin(frame, now)?.kind == Checkin.Kind.SLEEPING) return false
        val lastActivityAt = FrameTime.parse(frame.activityTimestamp) ?: return false
        return now - lastActivityAt > 60 * 60 * 1000
    }

    fun hasActivityLog(frame: Frame): Boolean = FrameTime.parse(frame.activityTimestamp) != null

    /** The SPA's frameIsActive: what puts a frame in "Active" on the list. */
    fun isActive(frame: Frame, now: Double = FrameTime.nowMs()): Boolean = when {
        frame.activeConnections > 0 || frame.connected == true -> true
        isStale(frame, now) -> false
        hasActivityLog(frame) -> true
        else -> frame.status == "ready" || frame.status in statusesWithSpinner
    }

    /**
     * "online" / "offline" / "stale" on the cloud, the backend's status word
     * ("ready", "deploying", "connected") on a backend.
     */
    fun label(frame: Frame, now: Double = FrameTime.nowMs()): String {
        val stale = isStale(frame, now)
        val connected = frame.connected
        return when {
            frame.status == "active" && connected != null -> if (connected) "online" else if (stale) "stale" else "offline"
            frame.status == "ready" && frame.activeConnections > 0 -> "connected"
            stale -> "stale"
            else -> frame.status
        }
    }

    fun needsInitialDeploy(frame: Frame, plane: PlaneKind): Boolean {
        if (plane == PlaneKind.CLOUD || frame.managedBy == "cloud") {
            return frame.scenesChecksum.isNullOrEmpty() && !hasActivityLog(frame)
        }
        if (frame.mode == "embedded" && hasActivityLog(frame)) return false
        return frame.lastSuccessfulDeployAt.isNullOrEmpty()
    }

    /** The one line under a frame's name (the SPA's frameActivityDescription). */
    fun activity(frame: Frame, plane: PlaneKind, now: Double = FrameTime.nowMs()): String {
        DeployProgress.view(frame, now)?.let { if (it.status == DeployProgressView.Status.RUNNING) return it.caption }
        if (needsInitialDeploy(frame, plane)) return "waiting for first deploy"
        return checkinDescription(frame, now)
            ?: FrameTime.relative(frame.activityTimestamp, now)?.let { "last seen $it" }
            ?: "no logs yet"
    }

    /** The healthy / busy / trouble color of the status dot. */
    enum class Tone { GOOD, BUSY, WARN, BAD, IDLE }

    fun tone(frame: Frame, now: Double = FrameTime.nowMs()): Tone {
        val firmware = firmwareUpdate(frame, now)?.kind
        if (DeployProgress.isRunning(frame, now) || firmware == FirmwareUpdateProgress.Kind.RUNNING) return Tone.BUSY
        if (firmware == FirmwareUpdateProgress.Kind.FAILED) return Tone.BAD
        val word = label(frame, now)
        return when {
            word in setOf("online", "connected", "ready") -> Tone.GOOD
            word == "stale" || word == "offline" ->
                if (checkin(frame, now)?.kind == Checkin.Kind.SLEEPING) Tone.IDLE else Tone.WARN
            word in statusesWithSpinner -> Tone.BUSY
            "fail" in word || "error" in word || word == "revoked" -> Tone.BAD
            else -> Tone.IDLE
        }
    }

    // region firmware updates

    data class FirmwareUpdateProgress(
        val kind: Kind, val label: String, val title: String, val percent: Int?, val version: String?,
    ) {
        enum class Kind(val wire: String) { RUNNING("running"), FAILED("failed") }
    }

    private const val FIRMWARE_STALE_MS = 15 * 60 * 1000.0
    private const val FIRMWARE_NO_PROGRESS_STALE_MS = 45 * 60 * 1000.0
    private const val FIRMWARE_FAILURE_SHOWN_MS = 6 * 60 * 60 * 1000.0
    private val byteCount = Regex("""(\d+)/(\d+)""")

    /** The SPA's frameFirmwareUpdateProgress. */
    fun firmwareUpdate(frame: Frame, now: Double = FrameTime.nowMs()): FirmwareUpdateProgress? {
        val update = frame.firmwareUpdate
        val status = update["status"].strictString ?: return null
        val age = FrameTime.parse(update["at"])?.let { now - it } ?: Double.POSITIVE_INFINITY
        val version = update["version"].strictString?.ifEmpty { null }
        val named = version?.let { " $it" }.orEmpty()
        val detail = update["detail"].strictString.orEmpty()
        return when (status) {
            "waiting", "downloading", "progress" -> {
                val bytes = byteCount.matchEntire(detail)?.groupValues
                val total = bytes?.get(2)?.toDouble() ?: 0.0
                val percent = if (total > 0) minOf(100, FrameTime.jsRound(bytes!![1].toDouble() / total * 100)) else null
                if (age > (if (percent == null) FIRMWARE_NO_PROGRESS_STALE_MS else FIRMWARE_STALE_MS)) {
                    if (age > FIRMWARE_FAILURE_SHOWN_MS) return null
                    return FirmwareUpdateProgress(
                        FirmwareUpdateProgress.Kind.FAILED, "update stalled",
                        "The firmware update$named stopped reporting${percent?.let { " at $it%" }.orEmpty()}; the frame " +
                            "may have lost its connection or restarted. See the ota or cloud:upgrade lines in Logs.",
                        percent, version,
                    )
                }
                val phrase = if (detail.isNotEmpty() && bytes == null && detail != version) ": $detail" else ""
                FirmwareUpdateProgress(
                    FirmwareUpdateProgress.Kind.RUNNING,
                    percent?.let { "updating firmware $it%" } ?: "updating firmware",
                    if (status == "waiting") {
                        "Waiting for the frame's render to finish before downloading FrameOS$named"
                    } else {
                        "Downloading FrameOS$named${percent?.let { " ($it%)" }.orEmpty()}$phrase"
                    },
                    percent, version,
                )
            }
            "verified" -> {
                if (age > FIRMWARE_STALE_MS || (version != null && frame.frameosVersion == version)) return null
                FirmwareUpdateProgress(
                    FirmwareUpdateProgress.Kind.RUNNING, "rebooting into${named.ifEmpty { " the update" }}",
                    "Firmware verified; the frame restarts into FrameOS$named", 100, version,
                )
            }
            "error" -> {
                if (age > FIRMWARE_FAILURE_SHOWN_MS) return null
                FirmwareUpdateProgress(
                    FirmwareUpdateProgress.Kind.FAILED, "update failed",
                    "The firmware update failed: ${detail.ifEmpty { "unknown error" }}. See the ota or cloud:upgrade lines in Logs.",
                    null, version,
                )
            }
            else -> null
        }
    }

    /** The cloud's notify_update_available is queued and unapplied. */
    fun upgradeIsQueued(frame: Frame): Boolean = "notify_update_available" in frame.pendingCommandTypes

    /** The status word the frames list shows: firmware first, then the label. */
    fun headline(frame: Frame, now: Double = FrameTime.nowMs()): String =
        firmwareUpdate(frame, now)?.label ?: if (upgradeIsQueued(frame)) "update queued" else label(frame, now)

    // endregion
}
