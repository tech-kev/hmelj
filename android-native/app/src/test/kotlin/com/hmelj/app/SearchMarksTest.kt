package com.hmelj.app

import com.hmelj.app.data.mail.SearchMarks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SearchMarksTest {
    private fun marked(text: String, vararg words: String, inside: Boolean = true) = SearchMarks(words.toList()).find(text, inside).map { text.substring(it) }

    @Test
    fun `Umlaute, Akzente und Großschreibung stören nicht`() {
        assertEquals(listOf("Übung"), marked("Die Übung", "ubung"))
        assertEquals(listOf("Ubung"), marked("Die Ubung", "übung"))
        assertEquals(listOf("U\u0308bung"), marked("Die U\u0308bung", "übung"))
        assertEquals(listOf("CAFÉ"), marked("Im CAFÉ.", "café"))
    }

    @Test
    fun `Im Betreff auch mitten im Wort, im Text nur am Anfang`() {
        assertEquals(listOf("rechnung"), marked("Jahresabrechnung", "rechnung"))
        assertEquals(emptyList<String>(), marked("Jahresabrechnung", "rechnung", inside = false))
        assertEquals(listOf("Rechnung"), marked("Rechnungen", "rechnung", inside = false))
        assertEquals(listOf("EU"), marked("Die EU und Neues", "eu"))
    }

    @Test
    fun `Überlappende Fundstellen werden eine`() {
        assertEquals(listOf("aaaa"), marked("aaaa", "aaa", "aa"))
        assertEquals(listOf("Haus", "Hof"), marked("Haus und Hof", "hof", "haus"))
    }

    @Test
    fun `Sonderzeichen und Leeres sind harmlos`() {
        assertEquals(emptyList<String>(), marked("", "x"))
        assertEquals(emptyList<String>(), marked("abc"))
        assertEquals(emptyList<String>(), marked("abc", "\u0308"))
        assertEquals(listOf("😀"), marked("ja 😀 nein", "😀"))
    }

    @Test
    fun `Die Fundstelle steht nah am Anfang der Vorschau`() {
        val text = "Wort ".repeat(500) + "Schornsteinfeger kommt " + "Rest ".repeat(500)
        val snippet = SearchMarks(listOf("schornst")).snippet(text)!!
        assertTrue(snippet, snippet.startsWith("… Wort") && snippet.indexOf("Schornst") < 40)
        assertNull(SearchMarks(listOf("fehlt")).snippet(text))
        assertEquals("kurz", SearchMarks(listOf("kurz")).snippet("kurz"))
    }
}
