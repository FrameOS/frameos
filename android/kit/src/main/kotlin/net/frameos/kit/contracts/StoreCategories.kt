package net.frameos.kit.contracts

/**
 * The FrameOS Cloud store's shelves, in shelf order: the SPA's
 * `frontend/src/utils/storeCategories.ts` (itself checked against the cloud's
 * `src/lib/categories.ts`). StoreCategoriesTest reads the SPA's file, so this
 * copy cannot drift from it.
 */
object StoreCategories {
    data class Shelf(val slug: String, val title: String)

    val shelves = listOf(
        Shelf("photos", "Photos"),
        Shelf("art", "AI sample images"),
        Shelf("video", "Video"),
        Shelf("audio", "Audio"),
        Shelf("clocks", "Clocks & time"),
        Shelf("calendar", "Calendars & agendas"),
        Shelf("weather", "Weather"),
        Shelf("transit", "Transit"),
        Shelf("dashboards", "Home & dashboards"),
        Shelf("games", "Games"),
        Shelf("fun", "Fun & animations"),
        Shelf("utilities", "Notes & tools"),
        Shelf("ai", "AI & generative"),
        Shelf("demos", "Demos & examples"),
        Shelf("system", "System"),
        Shelf("desktops", "Multi app layouts"),
        Shelf("layouts", "Single app layouts"),
        Shelf("devices", "Device layouts"),
    )

    /** Scenes without a (known) category land here, after the others. */
    val other = Shelf("other", "Other scenes")

    /** The shelf a scene belongs on (the SPA's storeShelfForCategory). */
    fun shelf(category: String?): Shelf {
        val slug = category.orEmpty().trim().lowercase()
        return shelves.firstOrNull { it.slug == slug } ?: other
    }

    /**
     * Where a shelf title sorts: its place in the list, "Other scenes" after
     * them, anything else (a backend repository, "My scenes") after that.
     */
    fun rank(title: String): Int {
        val index = shelves.indexOfFirst { it.title == title }
        return if (index >= 0) index else if (title == other.title) shelves.size else shelves.size + 1
    }
}
