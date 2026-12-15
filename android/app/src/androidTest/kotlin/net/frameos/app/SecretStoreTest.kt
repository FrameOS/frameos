package net.frameos.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

/** The credentials store, on a device's own Keystore. */
@RunWith(AndroidJUnit4::class)
class SecretStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun keepsWhatItIsGivenEncrypted() {
        val store = SecretStore(context, "frameos.test-secrets")
        store.set("credentials.a", """{"bearer":"fb_api_secret"}""")
        assertEquals("""{"bearer":"fb_api_secret"}""", SecretStore(context, "frameos.test-secrets").get("credentials.a"))
        val onDisk = context.getSharedPreferences("frameos.test-secrets", 0).getString("credentials.a", null)
        assertNotEquals(null, onDisk)
        assertEquals(false, onDisk!!.contains("fb_api_secret"))
        store.set("credentials.a", null)
        assertNull(store.get("credentials.a"))
    }

    /** What cannot be read back is nothing, and the account signs in again. */
    @Test
    fun readsWhatItCannotDecryptAsNothing() {
        context.getSharedPreferences("frameos.test-secrets", 0).edit().putString("credentials.b", "bm90IHNlYWxlZA==").commit()
        assertNull(SecretStore(context, "frameos.test-secrets").get("credentials.b"))
        assertNull(SecretStore(context, "frameos.test-secrets").get("credentials.none"))
    }
}
