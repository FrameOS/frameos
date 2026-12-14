package net.frameos.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import net.frameos.kit.contracts.CloudSettingsContract
import net.frameos.kit.contracts.DeployProgressContract
import net.frameos.kit.contracts.FrameTime
import net.frameos.kit.contracts.LayoutStarters
import net.frameos.kit.contracts.NaturalOrder
import net.frameos.kit.core.Account
import net.frameos.kit.core.AccountCredentials
import net.frameos.kit.core.ApiClient
import net.frameos.kit.core.ApiError
import net.frameos.kit.core.KitHost
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.services.CloudWebSignIn
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The kit's own tests run on a JVM (`:kit:test`). This is what Android does
 * its own way: the files packed into the app, the parts of Java's library an
 * Android version has or has not, the HTTP client's Android half.
 */
@RunWith(AndroidJUnit4::class)
class KitOnAndroidTest {
    @Test
    fun itsTablesAreInTheApp() {
        assertTrue("rotate" in CloudSettingsContract.shared.keys("linux", null))
        assertTrue(DeployProgressContract.shared.kinds.isNotEmpty())
        assertTrue(LayoutStarters.all.isNotEmpty())
    }

    @Test
    fun itsJavaIsThere() {
        assertEquals("2026-10-12T12:00:00Z", FrameTime.iso(FrameTime.parse("2026-10-12T14:00:00+02:00")!!))
        // RFC 7636, appendix B.
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", CloudWebSignIn.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
        assertEquals(listOf("Élan", "Frame 2", "frame 10"), listOf("frame 10", "Élan", "Frame 2").sortedWith(NaturalOrder))
    }

    /** Nothing listens there: an error with words, plain http not refused (network_security_config.xml). */
    @Test
    fun itsClientReachesABackendOverPlainHttp() = runBlocking {
        val backend = Account(PlaneKind.BACKEND, "http://127.0.0.1:9".toHttpUrl(), "", projectId = 1)
        val error = try {
            ApiClient(backend, AccountCredentials(), KitHost()).get("/api/frames")
            null
        } catch (error: ApiError) {
            error
        }
        assertEquals("Could not connect to 127.0.0.1:9.", error?.message)
    }

    /** The cloud is https only. */
    @Test
    fun itsClientNeverReachesTheCloudInTheClear() = runBlocking {
        val cloud = Account(PlaneKind.CLOUD, "http://cloud.frameos.net".toHttpUrl(), "")
        val error = try {
            ApiClient(cloud, AccountCredentials(), KitHost()).get("/api/frames")
            null
        } catch (error: ApiError) {
            error
        }
        assertEquals("The app does not connect to FrameOS Cloud without encryption.", error?.message)
    }
}
