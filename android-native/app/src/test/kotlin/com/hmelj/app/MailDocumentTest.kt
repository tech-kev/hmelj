package com.hmelj.app

import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.data.mail.PlainText
import com.hmelj.app.ui.mail.MailDocument
import com.hmelj.app.ui.mail.MailStyle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MailDocumentTest {
    private fun build(html: String, images: ImagePermission = ImagePermission.NONE, openQuotes: Boolean = false) =
        MailDocument.build(html, MailStyle("#111", "#555", "#00f", "#ccc"), images, openQuotes)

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
    fun `Zwanzigtausend Webadressen in einem Absatz kosten keine Minute`() {
        val addresses = (1..20_000).joinToString("<br>") { "https://a.example/$it" }
        val started = System.nanoTime()
        val out = build("<p>$addresses</p><p>${addresses.replace("<br>", " ")}</p>")
        assertTrue("${(System.nanoTime() - started) / 1_000_000} ms", System.nanoTime() - started < 5_000_000_000)
        assertEquals(40_000, Regex("<a href=\"https://a.example/").findAll(out).count())
        assertTrue(out.indexOf("/77\"") < out.indexOf("/78\""))
    }

    @Test
    fun `Bilder nur mit Erlaubnis`() {
        assertTrue("img-src data: ${MailDocument.INLINE_BASE};" in build("x"))
        assertTrue("img-src data: https: http:;" in build("x", ImagePermission.ALL))
        val marked = "<img src=\"hmelj-remote:https://a.example/b.png?a=1&amp;b=2\"><p style=\"background:url(&quot;hmelj-remote:https://a.example/c&quot;)\">x</p>"
        // Kein Zeichen für ein kaputtes Bild.
        assertTrue("<img alt=\"\">" in build(marked))
        assertEquals(2, MailDocument.blocked(marked, ImagePermission.NONE))
        assertFalse(MailDocument.REMOTE in build(marked, ImagePermission.ALL))
        assertEquals(0, MailDocument.blocked(marked, ImagePermission.ALL))
        assertTrue("src=\"${MailDocument.INLINE_BASE}logo@a\"" in build("<img src='cid:logo@a'>"))
    }

    @Test
    fun `Statt eines gesperrten Bildes steht sein Alternativtext, mit Erlaubnis das Bild`() {
        fun image(attributes: String) = "<a href=\"https://a.example\"><img $attributes src=\"hmelj-remote:https://a.example/b.png\"></a>"
        fun body(html: String, images: ImagePermission = ImagePermission.NONE) = build(html, images).substringAfter("<body>")
        val title = image("class=breit alt=\"Titel &lt;script&gt;a()&lt;/script&gt; &amp;amp; mehr\"")
        assertTrue("<a href=\"https://a.example\"><span class=\"breit hmelj-alt\">Titel &lt;script&gt;a()&lt;/script&gt; &amp;amp; mehr</span></a>" in body(title))
        assertFalse("<img" in body(title))
        for (allowed in listOf(ImagePermission.ALL, ImagePermission(all = false, listOf("a.example")))) {
            assertTrue("src=\"https://a.example/b.png\"" in body(title, allowed))
            assertFalse("hmelj-alt" in body(title, allowed))
        }
        // Nur für Maschinen gedacht: bleibt unsichtbar.
        for (hidden in listOf("alt=\" \"", "alt=Zählbild width=1 height=1", "alt=Zählbild style=\"display:none\"", "alt=Zählbild hidden")) {
            assertFalse(hidden, "hmelj-alt" in body(image(hidden)))
            assertTrue(hidden, "alt=\"\"" in body(image(hidden)))
        }
        // Eingebettete und fehlende Bilder betrifft das nicht.
        assertTrue("<img" in body("<img alt=Logo src=\"cid:logo@a\">"))
    }

    @Test
    fun `Von vertrauten Rechnern lädt nur, was wirklich dort liegt`() {
        val some = ImagePermission(all = false, listOf("gut.example"))
        val html = listOf(
            "https://gut.example/1", "https://cdn.gut.example:8443/2", "https://boese.example/3?gut.example", "https://gut.example.boese.example/4",
            "https://nichtgut.example/5", "https://gut.example@boese.example/6", "https://gut.example:x@boese.example/7",
        ).joinToString("") { "<img src=\"hmelj-remote:$it\" srcset=\"hmelj-remote:$it 2x\">" }
        val out = build(html, some)
        assertTrue("src=\"https://gut.example/1\" srcset=\"https://gut.example/1 2x\"" in out)
        assertTrue("src=\"https://cdn.gut.example:8443/2\"" in out)
        for (n in 3..7) assertFalse("$n", Regex("\"https://[^\"]*/$n").containsMatchIn(out))
        assertEquals(5, MailDocument.blocked(html, some))
        assertTrue("img-src data: ${MailDocument.INLINE_BASE} https://gut.example:* https://*.gut.example:* http://gut.example:* http://*.gut.example:*;" in out)
    }

    @Test
    fun `Eine Mail kann die Regel im Kopf nicht aushebeln`() {
        val out = build("</style></head><meta http-equiv='Content-Security-Policy' content='img-src *'><style>a{}</style>x")
        assertEquals(1, Regex("Content-Security-Policy").findAll(out).count())
        assertTrue(out.indexOf("Content-Security-Policy") < out.indexOf("a{}"))
    }

    @Test
    fun `Zitate vom Server bekommen einen Schalter`() {
        val html = "<p>Danke!</p><button class=\"hmelj-quote-toggle\">⋯</button><div class=\"hmelj-quoted\" style=\"color:red;display:none!important\">Alt</div>" +
            "<div class=\"hmelj-quoted\" style=\"display:none!important\">Älter</div>"
        val out = build(html).substringAfter("<body>")
        assertEquals(1, Regex("Zitat zeigen").findAll(out).count())
        assertFalse("hmelj-quote-toggle" in out)
        assertTrue("class=\"hmelj-quoted\" style=\"color:red\"" in out)
        assertFalse("display:none" in out)
        assertFalse("checked" in out)
        assertTrue("checked" in build(html, openQuotes = true).substringAfter("<body>"))
        assertFalse("Zitat zeigen" in build("<blockquote type=cite>Alt</blockquote>"))
        assertFalse("Zitat zeigen" in build("<p>x</p><button class=\"hmelj-quote-toggle\">⋯</button><div class=\"hmelj-quoted\"> </div>"))
    }

    @Test
    fun `Reiner Text behält Zeilen, Links und ein zugeklapptes Zitat`() {
        assertEquals(
            "<pre>a &lt;b&gt;\n<a href=\"https://x.example/?a=1&amp;b=2\">https://x.example/?a=1&amp;b=2</a>, <a href=\"https://www.y.example\">www.y.example</a> " +
                "und <a href=\"mailto:nora@post.example\">nora@post.example</a>.</pre>",
            PlainText.toHtml("a <b>\nhttps://x.example/?a=1&b=2, www.y.example und nora@post.example."),
        )
        val old = "> Kommst du am Samstag? Wir treffen uns um sechs.\n".repeat(4)
        for (head in listOf("Am 30.12.2026 um 18:02 schrieb Nora Stein <nora@post.example>:", "On Mon, Nora wrote:", "-----Ursprüngliche Nachricht-----", "Von: Nora\nGesendet: Montag", "From: Nora")) {
            assertTrue(head, "<pre class=\"hmelj-quoted\">" in PlainText.toHtml("Ja, ich komme gern und bringe Kuchen mit.\n\n$head\n$old"))
        }
        assertFalse("hmelj-quoted" in PlainText.toHtml("Ja.\n\nOn Mon, Nora wrote:\n$old"))
        assertFalse("hmelj-quoted" in PlainText.toHtml("Von: hier aus kommt man gut hin, sagt Lasse.\nMehr dazu morgen."))
    }

    @Test
    fun `Adressen ohne Link werden anklickbar, vorhandene Links bleiben`() {
        val out = build("<p>Siehe https://x.example/a. Oder <a href=\"https://y.example\">https://z.example</a></p>").substringAfter("<body>")
        assertTrue("Siehe <a href=\"https://x.example/a\">https://x.example/a</a>. Oder" in out)
        assertEquals(2, Regex("<a ").findAll(out).count())
    }

    @Test
    fun `Tief verschachtelte und sehr lange Mails bleiben bezahlbar`() {
        val nested = "<div class=\"hmelj-quoted\">".repeat(20_000) + "Ende https://a.example/x"
        val long = "<p>Zeile mit <a href=https://a.example>Link</a> und www.b.example</p>".repeat(20_000)
        for ((name, html) in listOf("verschachtelt" to nested, "lang" to long)) {
            val started = System.nanoTime()
            assertTrue(name, "a.example" in build(html))
            val millis = (System.nanoTime() - started) / 1_000_000
            // Ein Ausdruck, der quadratisch wächst, bräuchte hier Minuten.
            assertTrue("$name dauerte $millis ms", millis < 10_000)
        }
    }

    @Test
    fun `Der Anfang einer langen Mail kommt ohne ihre Gestaltung und ohne halbes Element`() {
        val html = "<style>${"a{color:red}".repeat(20_000)}</style><p>Anfang</p>" + "<p title=\"x\">y</p>".repeat(10_000)
        val start = MailDocument.beginning(html)
        assertTrue(start.startsWith("<p>Anfang</p>"))
        assertTrue(start.length in 50_000..60_000)
        assertTrue(start.lastIndexOf('>') > start.lastIndexOf('<'))
        assertEquals("kurz", MailDocument.beginning("kurz"))
        assertEquals("a", MailDocument.beginning("a<style>nie zu"))
    }

    @Test
    fun `Bilder behalten die Form, die der Absender nennt`() {
        fun image(attributes: String) = Regex("<img[^>]*>").find(build("<img $attributes>").substringAfter("<body>"))!!.value
        // Ein gestrecktes Abstandsbild, auch wenn das Bild selbst quadratisch ist.
        assertTrue("aspect-ratio:600/4!important" in image("width=600 height=4"))
        assertTrue("HEIGHT:20.5px;aspect-ratio:300/20.5!important" in image("style=\"color:red; width: 300px; HEIGHT:20.5px;\""))
        // Nur die Höhe: Sie gilt, und das Bild wird darin nicht gezerrt.
        assertTrue("height:20px!important;object-fit:contain" in image("height=20"))
        assertTrue("height:4px!important" in image("width=100% height=4"))
        for (free in listOf("width=600", "width=600 height=400 style=\"width:100%;height:auto\"", "height=50%", "width=0 height=auto")) assertFalse(free, "!important" in image(free))
    }
}
