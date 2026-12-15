package net.frameos.kit.core

import java.math.BigDecimal
import kotlin.math.abs
import kotlin.math.floor

/**
 * Any JSON value. Scene fields, scene state, frame settings and a few payloads
 * are scene- or plane-defined, so the app carries them as they are instead of
 * guessing a type: what it does not understand it sends back untouched (the
 * SPA's rule: "treat unsupported fields as absent, not fatal").
 *
 * Reading is by extension on `JsonValue?`, so a path through a document is
 * `frame["embedded"]["platform"].string`, null wherever a step is missing.
 * An absent key is Kotlin's null and JSON's null is [Null]: the two are
 * different answers on the wire ("keep it" and "clear it").
 */
sealed class JsonValue {
    data object Null : JsonValue()

    data class Bool(val value: Boolean) : JsonValue()

    /** A number, always a double, as in JavaScript: `300` and `300.0` are one value. */
    class Num(value: Double) : JsonValue() {
        // JSON writes no -0, and -0 == 0 wherever a value came from.
        val value: Double = if (value == 0.0) 0.0 else value

        override fun equals(other: Any?) = other is Num && value == other.value
        override fun hashCode() = value.hashCode()
        override fun toString() = "Num($value)"
    }

    data class Str(val value: String) : JsonValue()
    data class Arr(val values: List<JsonValue>) : JsonValue()

    /** Keys keep the order they came in, as JavaScript's do. */
    data class Obj(val entries: Map<String, JsonValue>) : JsonValue()

    /** JSON text, keys in their own order: what goes on the wire. */
    fun encode(): String = StringBuilder().also { write(it, sorted = false) }.toString()

    /** JSON text with the keys sorted, for comparing and for a line a person reads. */
    fun encodeSorted(): String = StringBuilder().also { write(it, sorted = true) }.toString()

    private fun write(out: StringBuilder, sorted: Boolean) {
        when (this) {
            is Null -> out.append("null")
            is Bool -> out.append(value)
            is Num -> out.append(if (value.isFinite()) formatNumber(value) else "null")
            is Str -> writeString(out, value)
            is Arr -> {
                out.append('[')
                values.forEachIndexed { index, item ->
                    if (index > 0) out.append(',')
                    item.write(out, sorted)
                }
                out.append(']')
            }
            is Obj -> {
                out.append('{')
                val keys = if (sorted) entries.keys.sorted() else entries.keys
                keys.forEachIndexed { index, key ->
                    if (index > 0) out.append(',')
                    writeString(out, key)
                    out.append(':')
                    entries.getValue(key).write(out, sorted)
                }
                out.append('}')
            }
        }
    }

    companion object {
        /** A Kotlin value as JSON: null, booleans, numbers, strings, lists, maps, and JSON itself. */
        fun of(value: Any?): JsonValue = when (value) {
            null -> Null
            is JsonValue -> value
            is Boolean -> Bool(value)
            is Number -> Num(value.toDouble())
            is String -> Str(value)
            is Iterable<*> -> Arr(value.map(::of))
            is Map<*, *> -> Obj(value.entries.associate { (key, item) -> key as String to of(item) })
            else -> throw IllegalArgumentException("${value::class.java.name} is not JSON")
        }

        /** Parses a whole JSON document; throws [JsonException] on anything that is not one. */
        fun parse(text: String): JsonValue = JsonParser(text).document()

        /** The same, null for what is no JSON. */
        fun parseOrNull(text: String): JsonValue? =
            try {
                parse(text)
            } catch (_: JsonException) {
                null
            }

        /** A number as JavaScript writes it: `300`, `0.5`, never `300.0` or `5.0E-4`. */
        fun formatNumber(value: Double): String = when {
            !value.isFinite() -> if (value.isNaN()) "NaN" else if (value > 0) "Infinity" else "-Infinity"
            value == floor(value) && abs(value) < 1e15 -> value.toLong().toString()
            abs(value) in 1e-6..1e21 -> BigDecimal(value.toString()).stripTrailingZeros().toPlainString()
            else -> value.toString()
        }

        private fun writeString(out: StringBuilder, text: String) {
            out.append('"')
            for (char in text) {
                when (char) {
                    '"' -> out.append("\\\"")
                    '\\' -> out.append("\\\\")
                    '\n' -> out.append("\\n")
                    '\r' -> out.append("\\r")
                    '\t' -> out.append("\\t")
                    else -> if (char < ' ') out.append("\\u%04x".format(char.code)) else out.append(char)
                }
            }
            out.append('"')
        }
    }
}

/** `jsonObject("name" to "Kitchen", "rotate" to 90)`. */
fun jsonObject(vararg entries: Pair<String, Any?>): JsonValue.Obj =
    JsonValue.Obj(entries.associate { (key, value) -> key to JsonValue.of(value) })

fun jsonObject(entries: Map<String, JsonValue>): JsonValue.Obj = JsonValue.Obj(entries)

fun jsonArray(vararg items: Any?): JsonValue.Arr = JsonValue.Arr(items.map(JsonValue::of))

operator fun JsonValue?.get(key: String): JsonValue? = (this as? JsonValue.Obj)?.entries?.get(key)

operator fun JsonValue?.get(index: Int): JsonValue? = (this as? JsonValue.Arr)?.values?.getOrNull(index)

val JsonValue?.isNull: Boolean get() = this is JsonValue.Null

/** The value unless it is absent or JSON null (JavaScript's `??`). */
val JsonValue?.nonNull: JsonValue? get() = if (this is JsonValue.Null) null else this

/** The text of a string, a number or a boolean. */
val JsonValue?.string: String?
    get() = when (this) {
        is JsonValue.Str -> value
        is JsonValue.Num -> JsonValue.formatNumber(value)
        is JsonValue.Bool -> value.toString()
        else -> null
    }

/** The string only when the JSON value IS a string (the SPA's `typeof x === 'string'`). */
val JsonValue?.strictString: String? get() = (this as? JsonValue.Str)?.value

/** The number only when the JSON value IS a number (`typeof x === 'number'`). */
val JsonValue?.strictNumber: Double? get() = (this as? JsonValue.Num)?.value

/** The boolean only when the JSON value IS one (`typeof x === 'boolean'`). */
val JsonValue?.strictBool: Boolean? get() = (this as? JsonValue.Bool)?.value

val JsonValue?.double: Double?
    get() = when (this) {
        is JsonValue.Num -> value
        is JsonValue.Str -> value.trim().toDecimalOrNull()
        is JsonValue.Bool -> if (value) 1.0 else 0.0
        else -> null
    }

/** Cut off towards zero. */
val JsonValue?.int: Int? get() = double?.toInt()

val JsonValue?.bool: Boolean?
    get() = when (this) {
        is JsonValue.Bool -> value
        is JsonValue.Num -> value != 0.0
        is JsonValue.Str -> when (value.lowercase()) {
            "true", "1", "yes", "on" -> true
            "false", "0", "no", "off", "" -> false
            else -> null
        }
        else -> null
    }

val JsonValue?.obj: Map<String, JsonValue>? get() = (this as? JsonValue.Obj)?.entries

val JsonValue?.array: List<JsonValue>? get() = (this as? JsonValue.Arr)?.values

/** The array's items, none when it is no array. */
val JsonValue?.items: List<JsonValue> get() = array.orEmpty()

private val decimal = Regex("""[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?""")

/** `toDoubleOrNull` without Java's extras (`1f`, `0x1p3`, `NaN`), which no plane reads as a number. */
internal fun String.toDecimalOrNull(): Double? = if (decimal.matches(this)) toDoubleOrNull() else null

class JsonException(message: String) : Exception(message)

/** RFC 8259, strictly: no comments, no trailing commas, no bare words. */
private class JsonParser(private val text: String) {
    private var at = 0

    fun document(): JsonValue {
        val value = value(0)
        skipSpace()
        if (at != text.length) fail("more text after the document")
        return value
    }

    private fun value(depth: Int): JsonValue {
        if (depth > MAX_DEPTH) fail("nested too deep")
        skipSpace()
        return when (peek()) {
            '{' -> obj(depth)
            '[' -> arr(depth)
            '"' -> JsonValue.Str(string())
            't' -> word("true", JsonValue.Bool(true))
            'f' -> word("false", JsonValue.Bool(false))
            'n' -> word("null", JsonValue.Null)
            else -> number()
        }
    }

    private fun obj(depth: Int): JsonValue {
        at++
        val entries = LinkedHashMap<String, JsonValue>()
        skipSpace()
        if (peek() == '}') {
            at++
            return JsonValue.Obj(entries)
        }
        while (true) {
            skipSpace()
            if (peek() != '"') fail("a key is missing")
            val key = string()
            skipSpace()
            if (peek() != ':') fail("a ':' is missing")
            at++
            entries[key] = value(depth + 1)
            skipSpace()
            when (peek()) {
                ',' -> at++
                '}' -> {
                    at++
                    return JsonValue.Obj(entries)
                }
                else -> fail("an object is not closed")
            }
        }
    }

    private fun arr(depth: Int): JsonValue {
        at++
        val values = ArrayList<JsonValue>()
        skipSpace()
        if (peek() == ']') {
            at++
            return JsonValue.Arr(values)
        }
        while (true) {
            values += value(depth + 1)
            skipSpace()
            when (peek()) {
                ',' -> at++
                ']' -> {
                    at++
                    return JsonValue.Arr(values)
                }
                else -> fail("an array is not closed")
            }
        }
    }

    private fun string(): String {
        at++
        val start = at
        // Most strings have no escape: cut them out whole.
        while (at < text.length && text[at] != '"' && text[at] != '\\' && text[at] >= ' ') at++
        if (peek() == '"') return text.substring(start, at++)
        val out = StringBuilder(text.substring(start, at))
        while (true) {
            val char = peek() ?: fail("a string is not closed")
            at++
            when {
                char == '"' -> return out.toString()
                char == '\\' -> out.append(escape())
                char < ' ' -> fail("a control character in a string")
                else -> out.append(char)
            }
        }
    }

    private fun escape(): Char {
        val char = peek() ?: fail("a string is not closed")
        at++
        return when (char) {
            '"', '\\', '/' -> char
            'b' -> '\b'
            'f' -> '\u000C'
            'n' -> '\n'
            'r' -> '\r'
            't' -> '\t'
            'u' -> {
                val hex = text.substring(at, minOf(at + 4, text.length))
                if (hex.length != 4 || !hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) fail("a bad \\u escape")
                at += 4
                hex.toInt(16).toChar()
            }
            else -> fail("a bad escape")
        }
    }

    private fun number(): JsonValue {
        val start = at
        while (at < text.length && (text[at] in '0'..'9' || text[at] in "+-.eE")) at++
        val literal = text.substring(start, at)
        if (!numberShape.matches(literal)) fail("not a value")
        return JsonValue.Num(literal.toDouble())
    }

    private fun word(word: String, value: JsonValue): JsonValue {
        if (!text.startsWith(word, at)) fail("not a value")
        at += word.length
        return value
    }

    private fun peek(): Char? = text.getOrNull(at)

    private fun skipSpace() {
        while (at < text.length && text[at] in " \t\r\n") at++
    }

    private fun fail(why: String): Nothing = throw JsonException("Not JSON at $at: $why")

    private companion object {
        const val MAX_DEPTH = 512
        val numberShape = Regex("""-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?""")
    }
}
