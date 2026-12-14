package net.frameos.kit.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import net.frameos.kit.RepoFixtures
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.get
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.nonNull
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string

/** The Android runner of docs/scene-form-fixtures.json and of docs/scene-app-fixtures.json's `key` section. */
class SceneFormTest {
    @Test
    fun `scene form corpus`() {
        for (case in RepoFixtures.cases(RepoFixtures.json("docs/scene-form-fixtures.json"), "cases", atLeast = 10)) {
            val name = case["name"].string
            val fields = SceneForm.stateFields(case["scene"])
            fun rows(all: List<JsonValue>) = all.map { field ->
                listOf("name", "label", "type", "value", "access", "role").associateWith { field[it].nonNull }
            }
            assertEquals(rows(case["expect"]["fields"].items), rows(fields.map { JsonValue.Obj(it.raw) }), "$name: fields")
            val visible = SceneForm.visiblePublicFields(fields, case["values"].items.map { it.obj.orEmpty() })
            assertEquals(case["expect"]["visible"].items.map { it.string }, visible.map { it.name }, "$name: visible")
        }
    }

    @Test
    fun `an Apply sends typed values`() {
        val fields = listOf("on" to "boolean", "count" to "integer", "zoom" to "float", "title" to "string", "bad" to "integer")
            .map { (name, type) -> SceneField(jsonObject("name" to name, "type" to type).entries) }
        val typed = jsonObject("on" to "true", "count" to "7.9", "zoom" to " 1.25x", "title" to "Hi", "bad" to "many").entries
        assertEquals(jsonObject("on" to true, "count" to 7, "zoom" to 1.25, "title" to "Hi").entries, SceneForm.applyState(fields, typed))
    }

    @Test
    fun `a select's options`() {
        val field = SceneField(jsonObject("options" to listOf("a", mapOf("value" to 1, "label" to "One"), mapOf("value" to "b"), 3)).entries)
        assertEquals(listOf("a" to "a", "1" to "One", "b" to "b"), field.options.map { it.value to it.label })
    }

    @Test
    fun `which scenes are one app`() {
        for (case in RepoFixtures.cases(RepoFixtures.json("docs/scene-app-fixtures.json"), "key", atLeast = 4)) {
            assertEquals(case["app"].strictString.orEmpty(), SceneApp.key(case["scene"]), case.encode())
        }
    }
}
