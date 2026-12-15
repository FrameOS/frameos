package net.frameos.kit.models

import net.frameos.kit.core.JsonValue

/**
 * A scene that can be installed on a frame ("Add scene"): a store scene on the
 * cloud, a saved scene or a catalog entry on a backend.
 */
data class CatalogItem(
    val id: String,
    val source: Source,
    val name: String,
    val description: String,
    val category: String? = null,
    val author: String? = null,
    /** An absolute URL, or a path on the plane (needs the account's credentials). */
    val image: String? = null,
    val flags: List<String> = emptyList(),
    val group: String,
) {
    sealed interface Source {
        /** A FrameOS Cloud store scene (public, or the account's own): its uuid. */
        data class CloudStore(val sceneId: String) : Source

        /** A backend's saved scene (`/api/templates`). */
        data class BackendTemplate(val templateId: String) : Source

        /** A backend catalog repository entry (its JSON, and the repository's url). */
        data class BackendRepository(val template: JsonValue, val repositoryUrl: String) : Source
    }

    /** Store scenes flagged `shell` run commands on the frame (the SPA asks first). */
    val needsShell: Boolean get() = "shell" in flags
}

data class CatalogPage(val items: List<CatalogItem>, val hasMore: Boolean = false)
