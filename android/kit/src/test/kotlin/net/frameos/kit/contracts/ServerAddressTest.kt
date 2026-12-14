package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.Account
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.string

/**
 * The Android runner of docs/server-address-fixtures.json: an address typed on
 * the self-hosted sign-in screen means what it means on every other plane.
 */
class ServerAddressTest {
    private val fixtures = RepoFixtures.json("docs/server-address-fixtures.json")

    private fun cases(section: String) = RepoFixtures.cases(checkNotNull(fixtures[section]), "cases")

    @Test
    fun `server address corpus`() {
        for (case in cases("splitAddress")) {
            val expected = ServerAddressParts(case["scheme"].string.orEmpty(), case["host"].string.orEmpty(), case["port"].int)
            assertEquals(expected, ServerAddress.split(case["input"].string.orEmpty()), case["input"].string)
        }
        for (case in cases("schemeFromPort")) {
            assertEquals(case["scheme"].string, ServerAddress.schemeFromPort(case["port"].int ?: 0), case.encode())
        }
        for (case in cases("normalizeScheme")) {
            val normalized = ServerAddress.normalizeScheme(case["scheme"].string.orEmpty(), case["port"].int ?: 0)
            assertEquals(case["expected"].string, normalized, case.encode())
        }
    }

    @Test
    fun `the backend an address names`() {
        for ((typed, url) in mapOf(
            "frames.local" to "http://frames.local:8989",
            "frames.local:8989" to "http://frames.local:8989",
            "https://frames.example.com" to "https://frames.example.com",
            "https://frames.example.com:443/" to "https://frames.example.com",
            "frames.example.com:8443" to "https://frames.example.com:8443",
            "[fd00::10]:8989" to "http://[fd00::10]:8989",
        )) {
            assertEquals(url, ServerAddress.backendBaseUrl(typed)?.let(Account::origin), typed)
        }
        for (typed in listOf("user:pw@frames.local", "ftp://frames.local", "", "frames.local:99999", "a b")) {
            assertNull(ServerAddress.backendBaseUrl(typed), typed)
        }
    }
}
