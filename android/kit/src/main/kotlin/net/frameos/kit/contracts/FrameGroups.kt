package net.frameos.kit.contracts

import net.frameos.kit.core.get
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.models.Frame

/**
 * The frames list's order: Active, Inactive, Archived, each by name (the SPA's
 * groupFramesByStatus, frontend/src/scenes/workspace/frameStatusGroups.ts).
 * Pinned with it by the `groups` section of docs/frame-status-fixtures.json.
 */
object FrameGroups {
    data class Group(val key: String, val label: String, val frames: List<Frame>)

    private val byName = compareBy(NaturalOrder, ::sortName).thenBy { it.id }

    fun byStatus(frames: List<Frame>, now: Double = FrameTime.nowMs()): List<Group> {
        val (archived, rest) = frames.partition { it.archived }
        val (active, inactive) = rest.partition { FrameStatus.isActive(it, now) }
        return listOf(
            Group("active", "Active", active.sortedWith(byName)),
            Group("inactive", "Inactive", inactive.sortedWith(byName)),
            Group("archived", "Archived", archived.sortedWith(byName)),
        ).filter { it.frames.isNotEmpty() }
    }

    /** Every frame in list order, for a picker. */
    fun ordered(frames: List<Frame>, now: Double = FrameTime.nowMs()): List<Frame> = byStatus(frames, now).flatMap { it.frames }

    /** `name ?? frameHost(frame)`: an empty name stays empty, as in the SPA. */
    private fun sortName(frame: Frame): String {
        frame["name"].strictString?.let { return it.trim() }
        val host = frame.frameHost.orEmpty()
        val user = frame["ssh_user"].string.orEmpty()
        return (if (user.isEmpty() || user == "pi") host else "$user@$host").trim()
    }
}
