package com.hmelj.app.data.mail

import java.text.Normalizer

/** Findet Suchwörter in einem Text so, wie das Suchverzeichnis sie findet: ohne Groß und Klein und ohne Akzente. */
class SearchMarks(words: List<String>) {
    private val wanted = words.map { word -> buildString { word.forEach { append(fold(it)) } } }.filter { it.isNotEmpty() }

    /** @param inside Auch mitten im Wort, wie im Betreff. Im Mailtext zählen nur Wortanfänge. */
    fun find(text: String, inside: Boolean): List<IntRange> {
        if (wanted.isEmpty() || text.isEmpty()) return emptyList()
        // Ein Zeichen kann beim Vereinfachen verschwinden (einzelne Akzente), deshalb die Stellen dazu.
        val folded = StringBuilder(text.length)
        val places = IntArray(text.length)
        for ((i, char) in text.withIndex()) fold(char).takeIf { it.isNotEmpty() }?.let { places[folded.length] = i; folded.append(it) }
        val found = ArrayList<IntRange>()
        for (word in wanted) {
            var at = folded.indexOf(word)
            while (at >= 0 && found.size < MOST) {
                val starts = at == 0 || !folded[at - 1].isLetterOrDigit()
                // So kurze Wörter kennt das Verzeichnis nur als Wortanfang.
                if (starts || (inside && word.length > 2)) found += places[at]..places[at + word.length - 1]
                at = folded.indexOf(word, at + 1)
            }
        }
        return found.sortedBy { it.first }.fold(ArrayList()) { merged, range ->
            val last = merged.lastOrNull()
            if (last != null && range.first <= last.last + 1) merged[merged.size - 1] = last.first..maxOf(last.last, range.last) else merged += range
            merged
        }
    }

    /** Ein Stück des Textes um die erste Fundstelle, null ohne eine. */
    fun snippet(text: String): String? {
        val first = find(text, inside = false).firstOrNull() ?: return null
        var from = (first.first - BEFORE).coerceAtLeast(0)
        if (from > 0) from = text.indexOf(' ', from).let { if (it in 0..<first.first) it + 1 else from }
        // Kein halbes Zeichen aus zwei Teilen.
        if (from > 0 && text[from].isLowSurrogate()) from++
        var to = (from + LENGTH).coerceAtMost(text.length)
        if (to < text.length && text[to - 1].isHighSurrogate()) to--
        return (if (from > 0) "… " else "") + text.substring(from, to)
    }

    private companion object {
        const val BEFORE = 24
        const val LENGTH = 160
        const val MOST = 50

        fun fold(char: Char): String {
            if (char < '\u0080') return char.lowercaseChar().toString()
            if (Character.getType(char) == Character.NON_SPACING_MARK.toInt()) return ""
            if (char.isSurrogate()) return char.toString()
            return Normalizer.normalize(char.toString(), Normalizer.Form.NFD).first().lowercaseChar().toString()
        }
    }
}
