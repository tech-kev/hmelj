package com.hmelj.app

import com.hmelj.app.ui.mail.MailDocument
import com.hmelj.app.ui.mail.MailStyle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MailDocumentTest {
    private fun build(html: String, images: Boolean = false) = MailDocument.build(html, MailStyle("#111", "#555", "#00f", "#ccc"), images)

    @Test
    fun `Ausführbares fliegt heraus`() {
        val out = build(
            "<script>a()</script><img src=x onerror=a()><a href=' java\nscript:a()'>x</a><svg onload=a()><script>b()</script></svg>" +
                "<iframe srcdoc='<b>x'></iframe><meta http-equiv=refresh content='0;url=https://boese.example'><base href=https://boese.example>" +
                "<form action=https://boese.example><input name=p>Rest</form><object data=x></object><link rel=stylesheet href=https://boese.example/a.css>",
        ).substringAfter("<body>")
        for (bad in listOf("<script", "onerror", "onload", "script:", "<iframe", "refresh", "<base", "<form", "<object", "<link")) assertFalse(bad, bad in out)
        assertTrue("Rest" in out)
    }

    @Test
    fun `Bilder nur mit Erlaubnis`() {
        assertTrue("img-src data: ${MailDocument.INLINE_BASE};" in build("x"))
        assertTrue("img-src data: https: http:;" in build("x", images = true))
        val marked = "<img src=\"hmelj-remote:https://a.example/b.png?a=1&amp;b=2\"><p style=\"background:url(&quot;hmelj-remote:https://a.example/c&quot;)\">x</p>"
        assertTrue("src=\"hmelj-remote:https://a.example/b.png" in build(marked))
        assertFalse(MailDocument.REMOTE in build(marked, images = true))
        assertTrue("src=\"${MailDocument.INLINE_BASE}logo@a\"" in build("<img src='cid:logo@a'>"))
    }

    @Test
    fun `Eine Mail kann die Regel im Kopf nicht aushebeln`() {
        val out = build("</style></head><meta http-equiv='Content-Security-Policy' content='img-src *'><style>a{}</style>x")
        assertEquals(1, Regex("Content-Security-Policy").findAll(out).count())
        assertTrue(out.indexOf("Content-Security-Policy") < out.indexOf("a{}"))
    }

    @Test
    fun `Zitate klappen zu, reine Weiterleitungen nicht`() {
        assertTrue("<details" in build("<p>Danke!</p><div class=gmail_quote>Alt</div>"))
        assertFalse("<details" in build("<blockquote type=cite>Alt</blockquote>"))
    }
}
