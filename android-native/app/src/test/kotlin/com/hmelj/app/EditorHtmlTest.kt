package com.hmelj.app

import com.hmelj.app.ui.editor.Block
import com.hmelj.app.ui.editor.ComposeHtml
import com.hmelj.app.ui.editor.ComposeParts
import com.hmelj.app.ui.editor.Inline
import com.hmelj.app.ui.editor.Paragraph
import com.hmelj.app.ui.editor.RichHtml
import com.hmelj.app.ui.editor.RichText
import com.hmelj.app.ui.editor.Run
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EditorHtmlTest {
    private fun p(text: String, block: Block = Block.TEXT) = Paragraph(block, if (text.isEmpty()) emptyList() else listOf(Run(text)))
    private fun read(html: String) = RichHtml.read(html).paragraphs

    @Test
    fun `Alles kommt so zurück, wie es hineinging`() {
        val text = RichText(
            listOf(
                Paragraph(runs = listOf(Run("Hallo "), Run("Nora", setOf(Inline.BOLD, Inline.ITALIC)), Run(" & <du>", setOf(Inline.UNDERLINE)))),
                p(""), p(""), p("eins", Block.BULLET), p("", Block.BULLET), p("zwei", Block.NUMBER),
                p("Zitat", Block.QUOTE), p("", Block.QUOTE), p("mehr", Block.QUOTE),
                Paragraph(runs = listOf(Run("Seite", setOf(Inline.BOLD), "https://post.example/?a=1&b=\"2\""))),
                p("zwei  Leerzeichen   und Ende "), p(" vorn"), p(""),
            ),
        )
        assertEquals(text, RichHtml.read(RichHtml.write(text)))
        assertEquals(RichText(), RichHtml.read(RichHtml.write(RichText())))
    }

    @Test
    fun `Liest, was andere Programme schreiben`() {
        // Chrome im Web, Outlook, einfache Zeilen.
        assertEquals(listOf(p("a"), p("b"), p(""), p("c")), read("a<div>b</div><div><br></div><div>c</div>"))
        assertEquals(listOf(p("a"), p("b")), read("<p>a</p>\n  <p>b</p>\n"))
        assertEquals(listOf(p("a"), p("b")), read("a<br>b<br>"))
        assertEquals(listOf(p("a", Block.BULLET), p("b", Block.BULLET)), read("<ul>\n<li>a</li>\n<li><p>b</p></li>\n</ul>"))
        assertEquals(listOf(p("a b")), read("a\n   b"))
        assertEquals(setOf(Inline.BOLD), read("<span style='font-weight:700'>x</span>").single().runs.single().styles)
        assertEquals(listOf(p("a"), p("b")), read("<pre>a\nb</pre>"))
    }

    @Test
    fun `Meldet Formatierung, die verloren ginge`() {
        for (html in listOf(
            "<table><tr><td>x</td></tr></table>", "<font color=red>x</font>", "<span style='color:red'>x</span>", "<img src=x>", "<h1>x</h1>",
            "<ul><li>a<ul><li>b</li></ul></li></ul>", "<div style='text-align:center'>x</div>", "<s>x</s>",
        )) assertTrue(html, RichHtml.losesFormatting(html))
        val all = RichText(listOf(Paragraph(runs = listOf(Run("x", Inline.entries.toSet(), "https://a"))), p("a", Block.BULLET), p("b", Block.QUOTE)))
        assertFalse(RichHtml.losesFormatting(RichHtml.write(all)))
        assertFalse(RichHtml.losesFormatting("<div>a <b style='font-weight:bold'>b</b></div>"))
        assertFalse(RichHtml.losesFormatting("<div class='compose-body' style='font-family:Arial'>a</div>"))
    }

    @Test
    fun `Signatur und Zitat bleiben Zeichen für Zeichen`() {
        val signature = "<div class='x signature-wrap'><DIV class=\"signature\"><table><tr><td>A > B</td></tr></table></DIV></div>"
        val quote = "<div class=\"quoted-block\">Alt<div>tief<!-- </div> --><div title=\"a > b\">x</div><div class=\"signature-wrap\">alt</div></div></div>"
        for (above in listOf(false, true)) {
            val parts = ComposeParts("<div>Neu</div>", signature, quote, above)
            assertEquals(parts, ComposeHtml.split(ComposeHtml.join(parts)))
        }
    }

    @Test
    fun `Trennt auch ohne alle Teile`() {
        assertEquals(ComposeParts("<p>a</p>"), ComposeHtml.split("<p>a</p>"))
        val open = ComposeHtml.split("<p>a</p><div class=\"quoted-block\"><div>nie zu")
        assertEquals("<p>a</p>", open.body)
        assertEquals("<div class=\"quoted-block\"><div>nie zu", open.quote)
        assertNull(open.signature)
    }
}
