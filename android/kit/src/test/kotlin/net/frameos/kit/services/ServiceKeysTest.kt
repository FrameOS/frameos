package net.frameos.kit.services

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import net.frameos.kit.core.JsonValue

/**
 * Service keys (docs/service-keys.md): a service is any name an app's
 * config.json `settings` lists, and a cloud row's key choices follow its
 * grant. The iOS kit's ServiceKeysTests.
 */
class ServiceKeysTest {
    @Test
    fun `an install grants what the scenes declare`() {
        val scenes = JsonValue.parse(
            """
            [{"id": "a", "apps": {"w": {"sources": {"config.json": "{\"settings\": [\"acmeWeather\", \"openAI\"]}"}}},
              "nodes": [{"type": "app", "data": {"sources": {"config.json": "{\"settings\": [\"tides\"]}"}}}]}]
            """,
        )
        assertEquals(serviceSettingGroups + listOf("acmeWeather", "tides"), declaredServiceSettingGroups(scenes))
        assertEquals(serviceSettingGroups, declaredServiceSettingGroups(null))
    }

    @Test
    fun `key choices follow the grant`() {
        val keys = JsonValue.parse("""{"rt-1": {"openAI": "k_work00000001", "unsplash": null}, "rt-2": {"openAI": "default"}}""")
        val expected = JsonValue.parse("""{"rt-1": {"openAI": null, "unsplash": "default"}, "rt-2": {"openAI": null}}""")
        assertEquals(expected, serviceKeysFollowingGrant(keys, listOf("unsplash")))
        assertNull(serviceKeysFollowingGrant(null, listOf("openAI")))
    }
}
