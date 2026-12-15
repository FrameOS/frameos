package net.frameos.app

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore

/**
 * The models a test makes, let go together when it ends ([clear], before the
 * plane closes and `Dispatchers.resetMain()`): a request a model still had out
 * would resume on a main dispatcher that is being taken away, and fail that
 * test or the next one ("Dispatchers.Main is used concurrently with setting
 * it").
 */
class TestModels {
    @PublishedApi internal val store = ViewModelStore()

    inline fun <reified T : ViewModel> keep(key: String, crossinline make: () -> T): T =
        ViewModelProvider.create(
            store,
            object : ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <M : ViewModel> create(modelClass: Class<M>): M = make() as M
            },
        )[key, T::class.java]

    fun clear() = store.clear()
}
