package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures

/** The store's shelves are a copy of the SPA's list: this reads the SPA's source and compares them, in order. */
class StoreCategoriesTest {
    @Test
    fun `shelves match the SPA`() {
        val source = RepoFixtures.text("frontend/src/utils/storeCategories.ts")
        val list = source.substringAfter("export const storeCategoryShelves: StoreCategoryShelf[] = [").substringBefore("\n]")
        val shelf = Regex("""\{\s*slug:\s*'([^']+)',\s*title:\s*'([^']+)'(?:,\s*kind:\s*'[^']+')?\s*\}""")
        val spa = shelf.findAll(list).map { StoreCategories.Shelf(it.groupValues[1], it.groupValues[2]) }.toList()
        assertTrue(spa.size >= 10)
        assertEquals(spa, StoreCategories.shelves)
        val other = StoreCategories.other
        assertTrue("{ slug: '${other.slug}', title: '${other.title}', kind: 'scene' }" in source)
    }

    @Test
    fun `unknown categories go to Other`() {
        assertEquals("Weather", StoreCategories.shelf(" Weather ").title)
        assertEquals("Other scenes", StoreCategories.shelf(null).title)
        assertEquals("Other scenes", StoreCategories.shelf("gardening").title)
        assertTrue(StoreCategories.rank("Photos") < StoreCategories.rank("Other scenes"))
        assertTrue(StoreCategories.rank("Other scenes") < StoreCategories.rank("My scenes"))
    }
}
