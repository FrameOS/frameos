package net.frameos.kit.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class JsonValueTest {
    @Test
    fun `reads a document and writes it back in its own order`() {
        val text = """{"b":[1,2.5,-3e2,true,null],"a":{"text":"tab\t \"q\" é \u00e9 \ud83d\ude00"},"z":""}"""
        val value = JsonValue.parse(text)
        assertEquals("""{"b":[1,2.5,-300,true,null],"a":{"text":"tab\t \"q\" é é 😀"},"z":""}""", value.encode())
        assertEquals(value, JsonValue.parse(value.encode()))
        assertTrue(value.encodeSorted().startsWith("""{"a":"""))
        assertEquals(2.5, value["b"][1].double)
        assertNull(value["b"][9])
        assertNull(value["no"]["such"]["path"].string)
    }

    @Test
    fun `is strict`() {
        for (text in listOf(
            "", " ", "OK", "{", "[1,]", "{\"a\":1,}", "{a:1}", "'a'", "01", "1.", ".5", "+1", "0x10", "NaN", "nul", "[1 2]",
            "\"a", "\"a\nb\"", "\"\\x\"", "\"\\u12g4\"", "\"\\u+123\"", "{} {}", "// no\n1", "[".repeat(10_000),
        )) {
            assertFailsWith<JsonException>(text) { JsonValue.parse(text) }
            assertNull(JsonValue.parseOrNull(text))
        }
    }

    @Test
    fun `numbers are one kind, written as JavaScript writes them`() {
        assertEquals(JsonValue.parse("300"), JsonValue.parse("300.0"))
        assertEquals(JsonValue.parse("0"), JsonValue.parse("-0"))
        assertEquals("0", JsonValue.parse("-0.0").encode())
        assertEquals("0.00001", JsonValue.Num(1e-5).encode())
        assertEquals("1234567890123", JsonValue.Num(1234567890123.0).encode())
        assertEquals("0.1", JsonValue.Num(0.1).string)
        assertEquals("null", JsonValue.Num(Double.NaN).encode())
        assertNull(JsonValue.Str("1f").double)
        assertNull(JsonValue.Str("NaN").double)
        assertEquals(7.5, JsonValue.Str(" 7.5 ").double)
    }

    /** "Keep it" and "clear it" are different answers on the wire. */
    @Test
    fun `an absent value is not JSON null`() {
        val value = jsonObject("cleared" to null)
        assertEquals(JsonValue.Null, value["cleared"])
        assertNull(value["absent"])
        assertNull(value["cleared"].nonNull)
        assertNotEquals<JsonValue>(jsonObject(), value)
        assertEquals("""{"cleared":null}""", value.encode())
    }
}
