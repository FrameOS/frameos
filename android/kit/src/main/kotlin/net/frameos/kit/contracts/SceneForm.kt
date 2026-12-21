package net.frameos.kit.contracts

import kotlin.math.truncate
import net.frameos.kit.core.JsonValue
import net.frameos.kit.core.array
import net.frameos.kit.core.bool
import net.frameos.kit.core.get
import net.frameos.kit.core.int
import net.frameos.kit.core.isNull
import net.frameos.kit.core.items
import net.frameos.kit.core.jsonObject
import net.frameos.kit.core.obj
import net.frameos.kit.core.strictNumber
import net.frameos.kit.core.strictString
import net.frameos.kit.core.string
import net.frameos.kit.core.toDecimalOrNull

/**
 * A scene's state field (the SPA's `StateField`, frontend/src/types.tsx): what
 * the scene settings form draws for a public field.
 */
data class SceneField(val raw: Map<String, JsonValue>) {
    val name: String get() = raw["name"].string.orEmpty()
    val label: String get() = raw["label"].string.orEmpty().ifEmpty { name }
    val type: String get() = raw["type"].string ?: "string"
    val access: String get() = raw["access"].string ?: "private"
    val role: String? get() = raw["role"].string
    val defaultValue: JsonValue? get() = raw["value"]
    val placeholder: String? get() = raw["placeholder"].string
    val hint: String? get() = raw["hint"].string
    val secret: Boolean get() = raw["secret"].bool == true
    val required: Boolean get() = raw["required"].bool == true
    val rows: Int? get() = raw["rows"].int
    val showIf: List<JsonValue> get() = raw["showIf"].items

    data class Option(val value: String, val label: String)

    /** A select's options: plain strings, or `{value, label}`. */
    val options: List<Option>
        get() = raw["options"].items.mapNotNull { option ->
            val value = option.strictString ?: option["value"].string ?: return@mapNotNull null
            Option(value, option["label"].string ?: value)
        }
}

/**
 * The scene settings form's rules, ported from the SPA and pinned to it by
 * docs/scene-form-fixtures.json: `sceneStateFields`
 * (frontend/src/utils/refreshInterval.ts: the implicit "Refresh interval
 * (seconds)" field) and `visiblePublicStateFields` / `coerceStateFieldValue`
 * (utils/showIf.ts).
 */
object SceneForm {
    const val REFRESH_INTERVAL = "refreshInterval"
    private const val REFRESH_INTERVAL_LABEL = "Refresh interval (seconds)"
    private const val DEFAULT_REFRESH_SECONDS = 300.0

    private fun refreshSeconds(value: JsonValue?): Double? =
        (value.strictNumber ?: value.strictString?.trim()?.toDecimalOrNull())?.takeIf { it.isFinite() && it > 0 }

    /**
     * Every state field of the scene in its own order, plus the implicit
     * refresh interval last when it declares none.
     */
    fun stateFields(scene: JsonValue?): List<SceneField> {
        val fields = scene["fields"].items.mapNotNull { it.obj }.map(::SceneField)
        val index = fields.indexOfFirst { it.role == REFRESH_INTERVAL }.takeIf { it >= 0 }
            ?: fields.indexOfFirst { it.name == REFRESH_INTERVAL && it.type in setOf("float", "integer") }
        if (index >= 0) {
            return fields.mapIndexed { at, field ->
                if (at == index) SceneField(field.raw + ("role" to JsonValue.Str(REFRESH_INTERVAL))) else field
            }
        }
        if (fields.any { it.name == REFRESH_INTERVAL }) return fields
        val seconds = refreshSeconds(scene["settings"]["refreshInterval"]) ?: DEFAULT_REFRESH_SECONDS
        return fields + SceneField(
            jsonObject(
                "name" to REFRESH_INTERVAL, "label" to REFRESH_INTERVAL_LABEL, "type" to "float",
                "value" to JsonValue.formatNumber(seconds), "persist" to "disk", "access" to "public",
                "role" to REFRESH_INTERVAL,
            ).entries,
        )
    }

    /**
     * The scene's seconds between renders (the SPA's sceneRefreshSeconds, with
     * no state): its refresh-interval field's value, else its settings'.
     */
    fun sceneRefreshSeconds(scene: JsonValue?): Double {
        val settingsDefault = refreshSeconds(scene["settings"]["refreshInterval"]) ?: DEFAULT_REFRESH_SECONDS
        val field = stateFields(scene).firstOrNull { it.role == REFRESH_INTERVAL } ?: return settingsDefault
        return refreshSeconds(field.defaultValue) ?: settingsDefault
    }

    /**
     * A raw form value coerced to the field's type, so `showIf` compares like
     * the SPA and the frame do. null: no value (the SPA's undefined).
     */
    private fun coerce(field: SceneField, value: JsonValue?): JsonValue? {
        if (value == null || value.isNull) return value
        return when (field.type) {
            "boolean" -> JsonValue.Bool(value == JsonValue.Bool(true) || value == JsonValue.Str("true"))
            "integer" -> integer(value)?.let { JsonValue.Num(it) }
            "float" -> float(value)?.let { JsonValue.Num(it) }
            else -> value
        }
    }

    private fun integer(value: JsonValue): Double? = value.strictNumber?.let(::truncate) ?: jsParseInt(value.string.orEmpty())

    private fun float(value: JsonValue): Double? = value.strictNumber ?: jsParseFloat(value.string.orEmpty())

    /** Field defaults overlaid with the given value maps, coerced. */
    private fun showIfValues(fields: List<SceneField>, sources: List<Map<String, JsonValue>>): Map<String, JsonValue> = buildMap {
        for (field in fields) {
            if (field.name.isEmpty()) continue
            val value = sources.lastOrNull { field.name in it }?.get(field.name) ?: field.defaultValue
            coerce(field, value)?.let { put(field.name, it) }
        }
    }

    /** The public fields to draw, given the current values (later maps win). */
    fun visiblePublicFields(fields: List<SceneField>, sources: List<Map<String, JsonValue>>): List<SceneField> {
        val publicFields = fields.filter { it.access == "public" }
        val values = showIfValues(publicFields, sources)
        return publicFields.filter { field ->
            field.showIf.isEmpty() || field.showIf.any { matches(it, values, field.name) }
        }
    }

    private fun matches(condition: JsonValue, values: Map<String, JsonValue>, currentField: String): Boolean {
        condition["and"].array?.let { all -> return all.all { matches(it, values, currentField) } }
        val actual = values[condition["field"].string.orEmpty().ifEmpty { currentField }]
        val expected = condition["value"]
        return when (condition["operator"].string) {
            "eq" -> jsEqual(actual, expected)
            "ne" -> !jsEqual(actual, expected)
            "gt" -> jsCompare(actual, expected)?.let { it > 0 } ?: false
            "lt" -> jsCompare(actual, expected)?.let { it < 0 } ?: false
            "gte" -> jsCompare(actual, expected)?.let { it >= 0 } ?: false
            "lte" -> jsCompare(actual, expected)?.let { it <= 0 } ?: false
            "in" -> expected.items.any { jsEqual(actual, it) }
            "notIn" -> expected.items.none { jsEqual(actual, it) }
            "empty" -> !truthy(actual)
            "notEmpty" -> truthy(actual)
            else -> if (expected != null) jsEqual(expected, actual) else truthy(actual)
        }
    }

    /** JavaScript's `===` on JSON values (absent equals only absent; objects and arrays compare by identity there). */
    private fun jsEqual(left: JsonValue?, right: JsonValue?): Boolean =
        left == right && left !is JsonValue.Obj && left !is JsonValue.Arr

    /**
     * `>` and friends as an order: strings as strings, a number and a numeric
     * string as numbers; null where every one of them is false.
     */
    private fun jsCompare(left: JsonValue?, right: JsonValue?): Int? {
        val a = left.strictString
        val b = right.strictString
        if (a != null && b != null) return a.compareTo(b)
        return (jsNumber(left) ?: return null).compareTo(jsNumber(right) ?: return null)
    }

    private fun jsNumber(value: JsonValue?): Double? = when (value) {
        is JsonValue.Num -> value.value
        is JsonValue.Bool -> if (value.value) 1.0 else 0.0
        is JsonValue.Null -> 0.0
        is JsonValue.Str -> value.value.trim().let { if (it.isEmpty()) 0.0 else it.toDecimalOrNull() }
        else -> null
    }

    private fun truthy(value: JsonValue?): Boolean = when (value) {
        null, is JsonValue.Null -> false
        is JsonValue.Bool -> value.value
        is JsonValue.Num -> value.value != 0.0
        is JsonValue.Str -> value.value.isNotEmpty()
        else -> true
    }

    private val leadingInt = Regex("""^\s*([+-]?\d+)""")
    private val leadingFloat = Regex("""^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)""")

    /** `parseInt(text)`: leading whitespace, a sign, then digits; null when none. */
    private fun jsParseInt(text: String): Double? = leadingInt.find(text)?.groupValues?.get(1)?.toDouble()

    /** `parseFloat(text)`: the longest leading decimal number; null when none. */
    private fun jsParseFloat(text: String): Double? = leadingFloat.find(text)?.groupValues?.get(1)?.toDouble()

    /**
     * The `state` an Apply sends (the SPA's expandedSceneLogic submit):
     * booleans as booleans, integers and floats as numbers, the rest as typed.
     */
    fun applyState(fields: List<SceneField>, values: Map<String, JsonValue>): Map<String, JsonValue> = buildMap {
        for (field in fields) {
            val value = values[field.name] ?: continue
            val typed = when (field.type) {
                "boolean" -> JsonValue.Bool(value.bool ?: false)
                "integer" -> integer(value)?.let { JsonValue.Num(it) }
                "float" -> float(value)?.let { JsonValue.Num(it) }
                else -> value
            }
            typed?.let { put(field.name, it) }
        }
    }
}
