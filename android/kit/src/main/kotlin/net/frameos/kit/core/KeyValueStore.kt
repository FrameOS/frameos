package net.frameos.kit.core

/**
 * Text kept under a key across launches. The app has two: an ordinary one for
 * the list of accounts ([AccountList]), and one encrypted with a key of the
 * Android Keystore for their credentials ([AccountCredentials]).
 */
interface KeyValueStore {
    fun get(key: String): String?

    /** null forgets the key. */
    fun set(key: String, value: String?)
}

/** Keeps nothing past the process: the tests', and a probe's that has nothing to keep. */
class MemoryStore : KeyValueStore {
    private val values = java.util.concurrent.ConcurrentHashMap<String, String>()

    override fun get(key: String): String? = values[key]

    override fun set(key: String, value: String?) {
        if (value == null) values.remove(key) else values[key] = value
    }
}
