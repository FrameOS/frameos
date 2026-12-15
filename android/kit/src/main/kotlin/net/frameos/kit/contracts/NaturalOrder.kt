package net.frameos.kit.contracts

import java.text.Normalizer

/**
 * Names in the order a person lists them, as the SPA's
 * `localeCompare(…, { numeric: true, sensitivity: "base" })`: without regard
 * to case or accents, "Frame 2" before "Frame 10", punctuation before digits
 * before letters. (The Java library's Collator has no numeric order, and
 * Android's has another one.)
 */
object NaturalOrder : Comparator<String> {
    private val marks = Regex("""\p{M}+""")
    private val pieces = Regex("""\d+|\D""")

    override fun compare(a: String, b: String): Int {
        val left = pieces.findAll(fold(a)).map { it.value }.iterator()
        val right = pieces.findAll(fold(b)).map { it.value }.iterator()
        while (left.hasNext() && right.hasNext()) {
            val order = comparePieces(left.next(), right.next())
            if (order != 0) return order
        }
        return left.hasNext().compareTo(right.hasNext())
    }

    private fun fold(text: String) = marks.replace(Normalizer.normalize(text, Normalizer.Form.NFD), "").lowercase()

    private fun comparePieces(a: String, b: String): Int {
        val rank = rank(a[0]).compareTo(rank(b[0]))
        if (rank != 0) return rank
        if (!a[0].isDigit()) return a.compareTo(b)
        // The longer number without its leading zeros is the larger one.
        val left = a.trimStart('0')
        val right = b.trimStart('0')
        return compareValuesBy(left, right, { it.length }, { it })
    }

    private fun rank(char: Char) = if (char.isLetter()) 2 else if (char.isDigit()) 1 else 0
}
