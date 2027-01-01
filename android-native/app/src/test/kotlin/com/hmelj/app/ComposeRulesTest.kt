package com.hmelj.app

import com.hmelj.app.data.compose.Identities
import com.hmelj.app.data.compose.Mailto
import com.hmelj.app.data.compose.PlainBody
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.compose.QuoteHtml
import com.hmelj.app.data.compose.Recipient
import com.hmelj.app.data.compose.Recipients
import com.hmelj.app.data.compose.SendGuards
import com.hmelj.app.data.compose.SendQuestion
import com.hmelj.app.data.compose.SendTimes
import com.hmelj.app.data.compose.Sender
import com.hmelj.app.data.compose.Signatures
import com.hmelj.app.data.compose.Suggestions
import com.hmelj.app.data.compose.WireContact
import com.hmelj.app.data.compose.WireGroup
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.compose.WireSignature
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.ui.compose.linkOf
import com.hmelj.app.ui.editor.ComposeHtml
import com.hmelj.app.ui.editor.ComposeParts
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Die Regeln rund ums Schreiben, ohne Datenbank und ohne Server. */
class ComposeRulesTest {
    // Empfänger

    @Test
    fun `Empfängerzeilen trennen nur dort, wo ein Empfänger endet`() {
        val people = Recipients.parse("\"Stein, Nora\" <nora@post.example>, jonas@post.example; 👥 Familie\nKim <kim@post.example>")
        assertEquals(listOf(Recipient("Stein, Nora", "nora@post.example"), Recipient("", "jonas@post.example"), Recipient("Familie", "", true), Recipient("Kim", "kim@post.example")), people)
        assertEquals("Hin und zurück bleibt alles gleich", people, Recipients.parse(Recipients.format(people)))
        assertTrue(people.all { it.valid })
        for (wrong in listOf("nora", "nora@", "@post.example", "a b@post.example")) assertFalse(wrong, Recipients.one(wrong)!!.valid)
        // Ein Name mit Anführungszeichen oder Zeilenumbruch darf keinen zweiten Empfänger einschmuggeln.
        val odd = Recipient("A\", böse@post.example, \"B", "gut@post.example")
        assertEquals(listOf(odd), Recipients.parse(odd.format()))
    }

    @Test
    fun `Vorschläge nennen eigene Adressen, Gruppen und Kontakte, aber niemanden zweimal`() {
        val own = listOf(WireIdentity("i", "Alex", "alex@post.example"))
        val groups = listOf(WireGroup("Alte Freunde"))
        val contacts = listOf(WireContact("Zoe Albrecht", "zoe@post.example"), WireContact("Alma", "alma@post.example"), WireContact("Alex", "ALEX@post.example"), WireContact("Kaputt al", "keine"))
        val found = Suggestions.of("al", own, groups, contacts, emptyList()).map { it.recipient.label }
        assertEquals(listOf("Alex", "Alte Freunde", "Zoe Albrecht", "Alma"), found)
        val rest = Suggestions.of("al", own, groups, contacts, listOf(Recipient("", "Alma@post.example"), Recipient("Alte Freunde", "", true))).map { it.recipient.label }
        assertEquals(listOf("Alex", "Zoe Albrecht"), rest)
        assertTrue(Suggestions.of("  ", own, groups, contacts, emptyList()).isEmpty())
    }

    // Absender und Signatur

    private val work = WireIdentity("w", "Alex Beispiel", "alex@firma.example", "arbeit", default = true)
    private val other = WireIdentity("w2", "Vertrieb", "vertrieb@firma.example", "arbeit")
    private val club = WireIdentity("v", "Kasse", "kasse@verein.example", "verein", catchAllDomain = "@verein.example")

    @Test
    fun `Die Antwort kommt von der Adresse, an die geschrieben wurde`() {
        val all = listOf(work, other, club)
        assertEquals(Sender(other), Identities.pick(all, "arbeit", listOf("x@post.example", "Vertrieb@Firma.example")))
        assertEquals(Sender(work), Identities.pick(all, "arbeit", listOf("x@post.example")))
        assertEquals(Sender(club, "turnier@verein.example"), Identities.pick(all, "verein", listOf("turnier@verein.example")))
        assertEquals("Exchange lässt keinen fremden Absender zu", Sender(club), Identities.pick(all, "verein", listOf("turnier@verein.example"), mapOf("verein" to "ews")))
        assertEquals("Ohne eigene Identität gilt die übliche", Sender(work), Identities.pick(all, "weg", emptyList()))
        assertNull(Identities.pick(emptyList(), "arbeit", emptyList()))
    }

    @Test
    fun `Was vor dem At steht, kann keine Kopfzeile verändern`() {
        for (good in listOf("turnier", "kasse+2027", "a.b")) assertTrue(good, Identities.validLocal(good))
        for (bad in listOf("", ".a", "a..b", "a b", "a\nBcc:x", "a@b", "a<b")) assertFalse(bad, Identities.validLocal(bad))
    }

    @Test
    fun `Signatur steht im Kasten des Desktops und nur, wo sie gewollt ist`() {
        val identity = work.copy(signatures = listOf(WireSignature("1", "Kurz", "Alex\nFirma & Co"), WireSignature("2", "Lang", "<b>Alex</b>")), defaultSignatureId = "2")
        assertEquals("2", Signatures.choose(identity)!!.id)
        assertEquals("1", Signatures.choose(identity, "1")!!.id)
        assertEquals("<div class=\"signature-wrap\"><br><br><div class=\"signature\">-- <br>Alex<br>Firma &amp; Co</div></div>", Signatures.html(identity, identity.signatures[0]))
        assertEquals("<div class=\"signature-wrap\"><br><br><div class=\"signature\"><b>Alex</b></div></div>", Signatures.html(identity.copy(signatureDelimiter = false), identity.signatures[1]))
        assertNull(Signatures.html(identity, null))
        assertFalse(Signatures.wanted(identity.copy(signatureOn = "never"), "new"))
        assertTrue(Signatures.wanted(identity.copy(signatureOn = "new"), "new"))
        assertFalse(Signatures.wanted(identity.copy(signatureOn = "new"), "reply"))
        assertTrue(Signatures.wanted(identity, "forward"))
    }

    // Zitat

    @Test
    fun `Im Zitat steht nie die Sperre der App und nichts, was beim Empfänger etwas ausführt`() {
        val html = QuoteHtml.clean(
            """<style>.rot{color:red} @media x{.rot{color:blue}}</style><p class="rot" onclick="x()">Hallo</p><script>x()</script><iframe src="https://x.example"></iframe>
               <img src="hmelj-remote:https://x.example/a.png"><div style="background:url(hmelj-remote:https://x.example/b.png)">b</div><a href="java
               script:x()">Link</a><!-- geheim --><div class="hmelj-quoted" style="display:none;color:green">alt</div><button class="hmelj-quote-toggle">…</button>""",
        )
        for (bad in listOf("hmelj-remote", "<script", "<iframe", "onclick", "script:", "geheim", "hmelj-quote", "display:none", "<style")) assertFalse(bad, bad in html)
        assertTrue(html, "<p style=\"color:red\">Hallo</p>" in html)
        assertTrue(html, "src=\"https://x.example/a.png\"" in html)
        assertTrue(html, "color:green" in html && ">alt</div>" in html)
    }

    @Test
    fun `Beim Schreiben lädt das Zitat nichts aus dem Netz`() {
        val stored = QuoteHtml.clean("""<img src="https://x.example/a.png" srcset="https://x.example/b.png 2x"><img src="//x.example/c.png"><td background="http://x.example/d.png"><div style="background-image:url('https://x.example/e.png')">x</div><img src="cid:1">""")
        val shown = QuoteHtml.forDisplay(stored)
        assertFalse(shown, Regex("(?<!hmelj-remote:)https?://").containsMatchIn(shown.replace("&quot;", "\"")))
        assertTrue("Bilder aus der Mail selbst bleiben", "src=\"cid:1\"" in shown)
        assertFalse("Die gesendete Fassung kennt die Sperre nicht", "hmelj-remote" in stored)
    }

    @Test
    fun `Alle Teile überstehen das Zusammensetzen mit Schrift und Zitat oben`() {
        val parts = ComposeParts("<div>Text</div>", "<div class=\"signature-wrap\">S</div>", "<div class=\"quoted-block\"><table><tr><td>Z</td></tr></table></div>", true, "font-family:'Open Sans', Arial")
        val html = ComposeHtml.join(parts)
        assertTrue(html, html.startsWith(parts.quote!!))
        assertEquals(parts, ComposeHtml.split(html))
        assertEquals("Der Desktop setzt eine Zeile dazwischen", parts, ComposeHtml.split(html.replace(parts.quote, parts.quote + "<br>")))
    }

    @Test
    fun `Die reine Textfassung behält Zeilen, Listen und Zitate`() {
        assertEquals("Hallo\n\nzweite\n- a\n- b\n> alt\n> > älter", PlainBody.of("<div>Hallo</div><div><br></div><div>zweite</div><ul><li>a</li><li>b</li></ul><blockquote><div>alt</div><blockquote>älter</blockquote></blockquote>").replace(">> ", "> > "))
        assertEquals("", PlainBody.of("<div><br></div>"))
    }

    // Nachfragen

    @Test
    fun `Fragt nach dem Anhang nur, wenn vom Anhängen die Rede ist`() {
        for (text in listOf("Anbei die Rechnung.", "Ich habe es angehängt", "siehe Anlage", "Die Datei hängt an.", "Ich füge dir das Bild bei.", "Please find attached", "Im Anhang findest du alles")) {
            assertTrue(text, SendGuards.mentionsAttachment(text))
        }
        for (text in listOf("", "Der Anhänger steht im Hof.", "Die Solaranlage läuft.", "Ich hänge fest", "Wir fügen uns")) assertFalse(text, SendGuards.mentionsAttachment(text))
        val settings = ServerSettings(attachmentReminder = true, subjectReminder = true)
        assertEquals(listOf(SendQuestion.NO_ATTACHMENT, SendQuestion.NO_SUBJECT), SendGuards.questions(settings, " ", "Anbei", 0))
        assertEquals(emptyList<SendQuestion>(), SendGuards.questions(settings, "Da", "Anbei", 1))
        assertEquals(emptyList<SendQuestion>(), SendGuards.questions(ServerSettings(attachmentReminder = false, subjectReminder = false), "", "Anbei", 0))
    }

    @Test
    fun `Beim Antworten an einen zählen nur andere, die nicht ich bin`() {
        val mine = { it: String -> it == "ich@post.example" }
        assertEquals(listOf("kim@post.example"), SendGuards.wouldAdd(listOf("Ich@post.example", "Kim@post.example"), listOf("kim@post.example", "nora@post.example"), listOf("nora@post.example"), mine))
        assertEquals(emptyList<String>(), SendGuards.wouldAdd(listOf("ich@post.example"), emptyList(), listOf("nora@post.example"), mine))
    }

    // Links

    @Test
    fun `mailto füllt nur die erlaubten Felder`() {
        assertEquals(
            Prefill("nora@post.example, kim+x@post.example", "a@post.example", "b@post.example", "Grüße & mehr", "Zeile 1\nZeile 2"),
            Mailto.parse("mailto:nora@post.example,kim+x@post.example?cc=a@post.example&BCC=b@post.example&subject=Gr%C3%BC%C3%9Fe%20%26%20mehr&body=Zeile%201%0D%0AZeile%202&attach=/data/data/com.hmelj.app/databases/hmelj.db&from=x@y.example"),
        )
        assertEquals("Ein Umbruch im Betreff wird keine Kopfzeile", "a Bcc: x@y.example", Mailto.parse("mailto:?subject=a%0D%0ABcc:%20x@y.example")!!.subject)
        assertNull(Mailto.parse("https://x.example"))
        assertEquals(Prefill(), Mailto.parse("mailto:"))
        Mailto.parse("mailto:%zz%F?subject=%")
    }

    @Test
    fun `Ein Link führt ins Web oder zu einer Mailadresse, sonst nirgendhin`() {
        assertEquals("https://beispiel.example/x", linkOf(" beispiel.example/x "))
        assertEquals("http://a.example", linkOf("http://a.example"))
        assertEquals("mailto:nora@post.example", linkOf("nora@post.example"))
        for (bad in listOf("", "wort", "javascript:alert(1)", "file:///data/x", "content://x.y/z", "a b.example")) assertNull(bad, linkOf(bad))
    }

    // Zeiten

    @Test
    fun `Später senden bietet nur Zeiten an, die noch kommen`() {
        fun at(time: String) = SendTimes.choices(ZonedDateTime.parse(time)).map { it.label to it.at.toString().take(16) }
        // Ein Freitag.
        assertEquals(
            listOf("Heute später" to "2027-01-01T13:00", "Morgen früh" to "2027-01-02T08:00", "Morgen Nachmittag" to "2027-01-02T13:00", "Montag früh" to "2027-01-04T08:00"),
            at("2027-01-01T09:20:00+01:00[Europe/Berlin]"),
        )
        assertEquals("Spät am Abend kein „Heute später“, sonntags ist Montag schon morgen", listOf("Morgen früh", "Morgen Nachmittag"), at("2027-01-03T20:00:00+01:00[Europe/Berlin]").map { it.first })
        for (hour in 0..23) {
            val now = ZonedDateTime.parse("2027-03-27T12:30:00+01:00[Europe/Berlin]").withHour(hour)
            assertTrue("$hour", SendTimes.choices(now).all { it.at.isAfter(now) })
        }
    }
}
