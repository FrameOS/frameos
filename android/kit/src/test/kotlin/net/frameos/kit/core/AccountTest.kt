package net.frameos.kit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import net.frameos.kit.contracts.ServerAddress
import okhttp3.HttpUrl.Companion.toHttpUrl

/**
 * Where the account's credentials may go, and when the sign-in screen warns: a
 * catalog picture's address is anyone's, and so is a typed backend address.
 */
class AccountTest {
    private fun account(url: String, kind: PlaneKind = PlaneKind.BACKEND) = Account(kind, url.toHttpUrl(), "a@b.c", projectId = 1)

    /**
     * The bearer (or the cloud's cookies) goes to the plane's own origin
     * alone. The same host on another port is another program, and the same
     * host over plain http can be read on the way.
     */
    @Test
    fun `credentials stay on the account's own origin`() {
        val backend = account("https://frames.example.com:8443")
        assertTrue(backend.isSameOrigin("https://frames.example.com:8443/api/repositories/system/samples/templates/x/image"))
        assertTrue(backend.isSameOrigin("HTTPS://Frames.Example.com:8443/x"))
        for (url in listOf(
            "http://frames.example.com:8443/x", "https://frames.example.com/x", "https://frames.example.com:9000/x",
            "https://frames.example.com.evil.example:8443/x", "https://frames.example.com:8443@evil.example/x",
            "ftp://frames.example.com:8443/x", "/api/templates/1/image",
        )) {
            assertFalse(backend.isSameOrigin(url), url)
        }
        // A default port said or not is one origin.
        assertTrue(account("http://frames.local").isSameOrigin("http://frames.local:80/x"))
        assertFalse(account("http://frames.local").isSameOrigin("https://frames.local/x"))
        assertTrue(account("http://[fd00::10]:8989").isSameOrigin("http://[fd00::10]:8989/x"))
        assertFalse(account("http://[fd00::10]:8989").isSameOrigin("http://[fd00::11]:8989/x"))
        assertFalse(Account(PlaneKind.CLOUD, Account.defaultCloudUrl, "").isSameOrigin("https://scenes.frameos.net/x"))
    }

    /** `Origin` as a browser writes it: the cloud compares it as text. */
    @Test
    fun `origin is written like a browser's`() {
        for ((url, origin) in mapOf(
            "https://Cloud.FrameOS.net" to "https://cloud.frameos.net",
            "HTTPS://cloud.frameos.net:443/" to "https://cloud.frameos.net",
            "http://Frames.local:8989" to "http://frames.local:8989",
            "http://localhost:80" to "http://localhost",
            "http://[::1]:3003" to "http://[::1]:3003",
            "https://Example.com:443/a?b#c" to "https://example.com",
        )) {
            assertEquals(origin, account(url).origin)
        }
        assertNull(Account.origin("file:///etc/hosts"))
        assertNull(Account.origin("relative/path"))
    }

    @Test
    fun `a plane is named by where it is`() {
        assertEquals("FrameOS Cloud", Account(PlaneKind.CLOUD, Account.defaultCloudUrl, "").planeLabel)
        assertEquals("FrameOS Cloud (localhost)", account("http://localhost:3000", PlaneKind.CLOUD).planeLabel)
        assertEquals("frames.local:8989", account("http://frames.local:8989").planeLabel)
    }

    /** The rule the frames use for an http:// provider, with the names a home network gives its hosts. */
    @Test
    fun `local hosts`() {
        for (host in listOf(
            "localhost", "LOCALHOST", "frames.local", "frames.local.", "nas", "frameos", "pi.lan", "box.fritz.box",
            "backend.home.arpa", "x.internal", "127.0.0.1", "10.4.0.16", "172.16.0.1", "172.31.255.255",
            "192.168.1.20", "169.254.3.4", "100.64.0.1", "100.127.255.255", "::1", "[::1]", "fe80::1",
            "fe80::1%en0", "febf::1", "fd00::10", "[fc00::1]",
        )) {
            assertTrue(LocalNetwork.isLocalHost(host), "$host is local")
        }
        for (host in listOf(
            "", "frames.example.com", "example.local.evil.com", "8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.1.1",
            "100.63.255.255", "100.128.0.1", "169.253.0.1", "2001:db8::1", "fec0::1", "999.1.1.1", "1.2.3",
            "localhost.example.com",
        )) {
            assertFalse(LocalNetwork.isLocalHost(host), "$host is not local")
        }
    }

    /** The sign-in screen's note: plain http to somewhere that is not the local network. */
    @Test
    fun `plain http beyond the local network`() {
        fun warns(typed: String) = ServerAddress.backendBaseUrl(typed)?.let(LocalNetwork::sendsInClearBeyondIt) ?: false
        for (typed in listOf("frames.example.com", "frames.example.com:8989", "http://frames.example.com", "203.0.113.7:8989")) {
            assertTrue(warns(typed), typed)
        }
        for (typed in listOf(
            "https://frames.example.com", "frames.example.com:8443", "frames.local", "frameos:8989", "192.168.1.20:8989",
            "[fd00::10]:8989", "100.100.20.3", "",
        )) {
            assertFalse(warns(typed), typed)
        }
    }

    @Test
    fun `accounts and credentials survive a relaunch`() {
        val store = MemoryStore()
        val cloud = Account(PlaneKind.CLOUD, Account.defaultCloudUrl, "a@b.c")
        val backend = account("http://[fd00::10]:8989")
        AccountList(store).apply { save(listOf(cloud, backend)); currentId = backend.id }
        assertEquals(listOf(cloud, backend), AccountList(store).load())
        assertEquals(backend.id, AccountList(store).currentId)

        val cookie = StoredCookie("s", "v", "frames.local", "/", expiresAt = null, secure = true, httpOnly = true, hostOnly = true)
        val credentials = AccountCredentials("fb_api_x", "9", listOf(cookie, cookie.copy(name = "t", expiresAt = 1_900_000_000_000)))
        credentials.save(store, backend.id)
        assertEquals(credentials, AccountCredentials.load(store, backend.id))
        assertNull(AccountCredentials.load(store, cloud.id))
        assertFalse("fb_api_x" in credentials.toString() || "value=v" in credentials.toString())
        AccountCredentials.delete(store, backend.id)
        assertNull(AccountCredentials.load(store, backend.id))
    }

    @Test
    fun `a store with something else in it is no accounts`() {
        for (text in listOf("", "{}", "[1]", """[{"id":"a","kind":"moon","base_url":"http://x"}]""", """[{"id":"a","kind":"cloud","base_url":"x"}]""")) {
            assertEquals(emptyList(), AccountList(MemoryStore().apply { set("frameos.accounts", text) }).load(), text)
        }
    }
}
