package net.frameos.app

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** The stores that keep a frame's model and an account's pages' models, and let them go. */
class ModelStoresTest {
    class Probe : ViewModel() {
        var cleared = false

        override fun onCleared() {
            cleared = true
        }
    }

    private fun probe(stores: ModelStores, key: String): Probe =
        ViewModelProvider.create(stores.owner(key), ViewModelProvider.NewInstanceFactory())[Probe::class.java]

    @Test
    fun `a key keeps its owner and its models until it is let go`() {
        val stores = ModelStores()
        assertSame(stores.owner("cloud/1"), stores.owner("cloud/1"), "one owner while kept: a decorator remembers it")
        val first = probe(stores, "cloud/1")
        val other = probe(stores, "backend/1")
        assertSame(first, probe(stores, "cloud/1"))
        assertNotSame(first, other, "two accounts' frame 1 are two frames")

        stores.keepOnly(setOf("backend/1"))
        assertTrue(first.cleared)
        assertFalse(other.cleared)
        assertNotSame(first, probe(stores, "cloud/1"), "afresh once let go")
    }
}
