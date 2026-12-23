package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.string

/** The Android runner of docs/service-key-fixtures.json. */
class ServicesTest {
    @Test
    fun `service key names`() {
        val cases = RepoFixtures.cases(RepoFixtures.json("docs/service-key-fixtures.json"), "names")
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            val expected = case["service"].string?.let { it to case["field"].string }
            assertEquals(expected, Services.ownKeyName(case["name"].string.orEmpty()), case.encode())
        }
    }

    @Test
    fun `services with keys`() {
        val settings: Map<String, JsonValue> = mapOf(
            "todoist" to jsonObject("token" to "td"), "plex" to jsonObject(), "ssh_keys" to jsonObject("keys" to "x"),
            "openAI" to jsonObject("backendApiKey" to "sk"), "unsplash" to jsonObject("accessKey" to "u"),
        )
        // A key only the control plane uses gives its service no section.
        assertEquals(listOf("unsplash", "todoist"), Services.withKeys(settings))
        assertEquals(listOf("todoist.token"), Services.fields("todoist", settings).map { it.label })
        assertEquals(Services.known.map { it.id } + listOf("plex", "todoist"), Services.grantable(settings))
    }
}
