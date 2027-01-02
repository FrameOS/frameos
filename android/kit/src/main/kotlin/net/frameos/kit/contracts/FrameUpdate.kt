package net.frameos.kit.contracts

import net.frameos.kit.core.PlaneKind
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.strictBool
import net.frameos.kit.core.strictString
import net.frameos.kit.models.Frame

/**
 * How a frame gets a newer FrameOS from its control plane, whether one is
 * waiting, and whether one is on its way. A port of the SPA's
 * `fleetUpdateVerbForFrame`, `fleetUpdateInFlight` and `updateAllTitle`
 * (frontend/src/scenes/workspace/fleetUpdateLogic.ts) and
 * `pendingFrameosUpgrade` (scenes/frame/frameLogic.ts); both replay
 * docs/frame-update-fixtures.json.
 */
object FrameUpdate {
    enum class Verb(val wire: String) {
        /** The cloud's `notify_update_available`: the frame fetches the release when it next checks in. */
        CLOUD_NOTIFY("cloudNotify"),

        /** A backend's ESP32 with two app slots: the signed release, over the air. */
        EMBEDDED_OTA("embeddedOta"),

        /** A card the backend reaches through its admin login alone: it updates itself. */
        DEVICE_UPGRADE("deviceUpgrade"),

        /** A Pi the backend has a shell on: a full deploy, with the FrameOS the backend was built with. */
        FULL_DEPLOY("fullDeploy"),
    }

    /** The version a frame runs and the one waiting for it. */
    data class Pending(val from: String, val to: String)

    /**
     * The verb that updates this frame from here; null when none does (a
     * virtual or Android frame, a Pico, a board with one app slot, a cloud
     * frame a backend lists).
     */
    fun verb(frame: Frame, plane: PlaneKind): Verb? {
        // A new FrameOS on an Android frame is a new APK, installed on the device.
        if (displayDevice(frame) == "android.frame") return null
        if (plane == PlaneKind.CLOUD) {
            // A cloud Pico serves no notify_update_available: its firmware is
            // a .uf2 copied onto the board.
            if (frame.hardware["platform"].strictString == "virtual") return null
            return if (CloudSettingsContract.shared.serves("notify_update_available", frame)) Verb.CLOUD_NOTIFY else null
        }
        if (frame.managedBy == "cloud") return null
        return when (frame.mode ?: "rpios") {
            "embedded" -> {
                val platform = frame["embedded"]["platform"].strictString.orEmpty()
                val takesOta = platform != "virtual" && !platform.startsWith("pico") && otaSupported(frame)
                if (takesOta) Verb.EMBEDDED_OTA else null
            }
            "buildroot" -> if (adminLoginIsOnlyAccess(frame)) Verb.DEVICE_UPGRADE else Verb.FULL_DEPLOY
            else -> Verb.FULL_DEPLOY
        }
    }

    /** An update asked for that has not settled: never ask again on top of it. */
    fun inFlight(frame: Frame, now: Double = FrameTime.nowMs()): Boolean =
        FrameStatus.upgradeIsQueued(frame) ||
            FrameStatus.firmwareUpdate(frame, now)?.kind == FrameStatus.FirmwareUpdateProgress.Kind.RUNNING ||
            DeployProgress.isRunning(frame, now) ||
            frame.status in FrameStatus.statusesWithSpinner

    /**
     * The FrameOS a frame runs, as its plane knows it: what the device told
     * the cloud, what a backend last deployed (or the device told it since).
     */
    fun runningVersion(frame: Frame, plane: PlaneKind): String? =
        if (plane == PlaneKind.CLOUD || frame.managedBy == "cloud") {
            bare(frame.frameosVersion)
        } else {
            release(frame["last_successful_deploy"]["frameos_version"].strictString)
        }

    /**
     * The FrameOS a frame is behind on, or null. [target] is the newest
     * release on the cloud, and the version the backend was built with on a
     * backend: that is what its frames are deployed with. A frame whose
     * version nobody knows is an install, not an update.
     */
    fun pending(frame: Frame, plane: PlaneKind, target: String?): Pending? {
        if (frame.archived) return null
        val from = runningVersion(frame, plane) ?: return null
        if (plane == PlaneKind.CLOUD) return bare(target)?.takeIf { it != from }?.let { Pending(from, it) }
        if (frame.managedBy == "cloud") return null
        val to = release(target)?.takeIf { it != from } ?: return null
        // What is no release number (a build of one's own) is behind; a newer one is not.
        val running = UpgradeStops.normalize(from) ?: return Pending(from, to)
        val offered = UpgradeStops.normalize(to) ?: return null
        return if (UpgradeStops.compare(running, offered) < 0) Pending(from, to) else null
    }

    /**
     * The active frames "Update all" asks: behind, updatable from here, and
     * with nothing on its way.
     */
    fun needing(frames: List<Frame>, plane: PlaneKind, target: String?, now: Double = FrameTime.nowMs()): List<Frame> =
        frames.filter {
            FrameStatus.isActive(it, now) && pending(it, plane, target) != null && verb(it, plane) != null && !inFlight(it, now)
        }

    /**
     * "Update 3 active frames to FrameOS 2026.12.3", and what is installed
     * first when a required upgrade stop lies on the way (docs/upgrade-stops.md).
     */
    fun updateAllTitle(frames: List<Frame>, plane: PlaneKind, target: String?, stops: List<UpgradeStop>): String {
        val version = frames.firstNotNullOfOrNull { pending(it, plane, target)?.to }
        val title = "Update ${frames.size} active ${if (frames.size == 1) "frame" else "frames"}" +
            version?.let { " to FrameOS $it" }.orEmpty()
        val firstStops = frames.mapNotNull {
            UpgradeStops.between(it.frameosVersion, target, UpgradeStops.component(it.isEmbedded), stops).firstOrNull()?.version
        }
        if (firstStops.isEmpty()) return title
        val first = if (firstStops.distinct().size == 1) "FrameOS ${firstStops[0]}" else "a required release"
        return "$title (${if (firstStops.size == frames.size) "all" else firstStops.size} to $first first)"
    }

    // region the parts

    private fun displayDevice(frame: Frame): String? =
        frame["device"].nonNull.strictString ?: frame.hardware["device"].strictString

    /** Whether the board's flash has two app slots (the SPA's embeddedOtaSupported). */
    private fun otaSupported(frame: Frame): Boolean {
        val embedded = frame["embedded"]
        val flash = embedded["layout"]["flash"]
        flash["otaSupported"].strictBool?.let { return it }
        val size = (flash["flashSize"].nonNull ?: embedded["flashSize"].nonNull).strictString
            ?: if (embedded["platform"].strictString == "esp32") "4MB" else "8MB"
        return size.uppercase().filterNot(Char::isWhitespace) !in setOf("2MB", "4MB")
    }

    /**
     * An adopted Buildroot card with no Remote, no SSH password and no keys
     * (the SPA's isAdminApiOnlyFrame).
     */
    private fun adminLoginIsOnlyAccess(frame: Frame): Boolean {
        val agent = frame["agent"]
        if (agent["agentEnabled"].bool == true && agent["agentRunCommands"].bool == true) return false
        if (frame["ssh_pass"].strictString.orEmpty().isNotBlank() || frame["ssh_keys"].items.isNotEmpty()) return false
        return frame["buildroot"]["adopted"].bool == true
    }

    /** A version as the cloud compares them: trimmed, without the tag's "v". */
    internal fun bare(value: String?): String? = value?.trim()?.removePrefix("v")?.removePrefix("V")?.ifEmpty { null }

    private val releaseNumber = Regex("""[0-9]+\.[0-9]+\.[0-9]+""")

    /** The SPA's normalizeFrameosVersion: the release number in it, else what stands before a "+". */
    private fun release(value: String?): String? {
        val text = value?.trim()?.ifEmpty { null } ?: return null
        return releaseNumber.find(text)?.value ?: text.substringBefore('+')
    }

    // endregion
}

/** What the account's plane can update its frames to. */
data class FrameReleases(
    val plane: PlaneKind,
    /** The newest published release, and the required upgrade stops listed with it. */
    val release: String? = null,
    val stops: List<UpgradeStop> = emptyList(),
    /** A backend's own FrameOS version: what it deploys. */
    val backendVersion: String? = null,
) {
    /** What a frame is compared with to say it is behind. */
    val target: String? get() = if (plane == PlaneKind.CLOUD) release else backendVersion

    /** An update waiting for a frame, in what the frame page says about it. */
    data class Offer(
        val verb: FrameUpdate.Verb, val from: String, val to: String,
        /** The sentence about a required upgrade stop on the way. */
        val notice: String? = null,
    )

    /** The update waiting for a frame that can take it from here, or null. */
    fun offer(frame: Frame): Offer? {
        val verb = FrameUpdate.verb(frame, plane) ?: return null
        val pending = FrameUpdate.pending(frame, plane, target) ?: return null
        // Only a full deploy brings the backend's own version: the others
        // fetch the newest release.
        val to = if (verb == FrameUpdate.Verb.FULL_DEPLOY) pending.to else FrameUpdate.bare(release) ?: pending.to
        return Offer(verb, pending.from, to, UpgradeStops.notice(pending.from, to, UpgradeStops.component(frame.isEmbedded), stops))
    }

    fun needing(frames: List<Frame>, now: Double = FrameTime.nowMs()): List<Frame> = FrameUpdate.needing(frames, plane, target, now)

    fun updateAllTitle(frames: List<Frame>): String = FrameUpdate.updateAllTitle(frames, plane, target, stops)
}
