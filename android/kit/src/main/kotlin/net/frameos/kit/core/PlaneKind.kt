package net.frameos.kit.core

/**
 * The two control planes a frame can belong to: FrameOS Cloud and a
 * self-hosted backend. The app speaks to both through the same canonical
 * `/api/...` routes the shared SPA calls (docs/api-triality.md); what differs
 * per plane on the wire is decided in one place, [ApiClient.resolve], the way
 * the SPA keeps it in frontend/src/utils/apiFetch.ts.
 */
enum class PlaneKind(val wire: String, val title: String) {
    CLOUD("cloud", "FrameOS Cloud"),
    BACKEND("backend", "Self-hosted backend");

    companion object {
        fun of(wire: String?): PlaneKind? = entries.firstOrNull { it.wire == wire }
    }
}
