package com.hmelj.app

import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.data.mail.KnownContact
import com.hmelj.app.data.mail.KnownIdentity
import com.hmelj.app.data.mail.MailDetails
import com.hmelj.app.data.mail.People
import com.hmelj.app.data.mail.SenderAuth
import com.hmelj.app.data.mail.SenderVerdict
import com.hmelj.app.data.mail.TrustedSenders
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.data.storage.SafeFileName
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Regeln der Mailansicht, die dasselbe ergeben müssen wie Server und Weboberfläche. */
class ReadingRulesTest {
    private fun settings(mode: String, vararg domains: String) = ServerSettings(externalImages = mode, trustedDomains = domains.toList())

    @Test
    fun `Bilder-Regel des Servers`() {
        val sender = "Post@News.Laden.example"
        assertEquals(ImagePermission.ALL, ImagePermission.of(settings("always"), sender))
        for (mode in listOf("ask", "never", "quatsch")) assertEquals(ImagePermission.NONE, ImagePermission.of(settings(mode, "laden.example"), sender))
        assertEquals(ImagePermission.NONE, ImagePermission.of(null, sender))
        assertEquals(ImagePermission.ALL, ImagePermission.of(settings("trusted", "laden.example"), sender))
        val other = ImagePermission.of(settings("trusted", "laden.example"), "x@anderer-laden.example")
        assertFalse(other.all)
        assertTrue(other.allows("laden.example"))
        assertTrue(other.allows("IMG.Laden.example."))
        assertFalse(other.allows("anderer-laden.example"))
        assertFalse(other.allows("laden.example.boese.example"))
        assertFalse(ImagePermission.of(settings("trusted", "laden.example"), "ohne-adresse").all)
    }

    @Test
    fun `Eingetragene Domains werden bereinigt`() {
        fun clean(entry: String) = ImagePermission.cleanDomain(entry)
        for (entry in listOf(" Laden.example ", "https://laden.example/pfad?x", "*.laden.example", ".laden.example.", "info@laden.example", "laden.example:8443", "http://a:b@laden.example#x")) {
            assertEquals(entry, "laden.example", clean(entry))
        }
        for (entry in listOf("", "  ", "*.", "a b", "x;img-src *", "laden.example 'unsafe-inline'")) assertEquals(entry, null, clean(entry))
    }

    @Test
    fun `Absender mit fremdem Namen fallen auf, bekannte nicht`() {
        val people = People.of(
            accounts = listOf("Ich@post.example"),
            contacts = listOf(KnownContact("Nora  Stein", "nora@post.example"), KnownContact("Nora Stein", "NORA@buero.example"), KnownContact("Bo", "bo@post.example"), KnownContact(null, "x@y.example")),
            trusted = TrustedSenders(listOf("ticket@firma.example")),
            identities = listOf(KnownIdentity("zweite@post.example", catchAllDomain = "verein.example")),
        )
        fun usual(name: String, address: String) = SenderVerdict.of(name, address, null, people).usualAddress
        assertEquals("nora@post.example", usual("nora stein", "nora@boese.example"))
        assertEquals(null, usual("Nora Stein", "nora@Buero.example"))
        assertEquals(null, usual("Nora Stein", "ticket@firma.example"))
        assertEquals(null, usual("Nora Stein", "ich@post.example"))
        assertEquals(null, usual("Nora Stein", "irgendwer@verein.example"))
        assertEquals(null, usual("Bo", "bo@boese.example"))
        assertEquals(null, usual("Lasse König", "lasse@boese.example"))
        assertTrue(SenderVerdict.of("A", "a@b.example", SenderAuth("fail"), people).failed)
        assertTrue(SenderVerdict.of("A", "a@b.example", SenderAuth("pass"), people).genuine)
        assertEquals(SenderVerdict(), SenderVerdict.of("A", "a@b.example", SenderAuth("partial"), people))
    }

    @Test
    fun `Kopfdaten der offenen Mail`() {
        val details = MailDetails.parse(
            """{"to":[{"name":"","address":"a@b.example"}],"cc":[{"address":"c@d.example"}],"bcc":null,"headers":{"auth":{"verdict":"pass","spf":"pass","dkim":null},
               "listUnsubscribe":{"http":"https://x.example"},"dispositionNotificationTo":"a@b.example"},"unsubscribed":null,"neu":1}""",
        )
        assertEquals("c@d.example", details.cc.single().address)
        assertEquals("pass", details.headers.auth?.verdict)
        assertTrue(details.newsletter && details.wantsReceipt)
        assertFalse(MailDetails.parse("""{"headers":{"listUnsubscribe":null,"dispositionNotificationTo":null}}""").run { newsletter || wantsReceipt })
        assertEquals(MailDetails(), MailDetails.parse("kaputt"))
    }

    @Test
    fun `Dateinamen aus Mails werden harmlos`() {
        assertEquals("Rechnung 2026.pdf", SafeFileName.of("Rechnung 2026.pdf"))
        assertEquals("_.._etc_passwd", SafeFileName.of("../../etc/passwd"))
        assertFalse(SafeFileName.of("../../../x").let { '/' in it || it.startsWith(".") })
        assertFalse('\\' in SafeFileName.of("..\\..\\windows\\x.exe"))
        assertEquals("fotoexe.jpg", SafeFileName.of("foto\u202Eexe.jpg"))
        assertEquals("ab.txt", SafeFileName.of("a\u0000\nb.txt"))
        for (empty in listOf("", " ", "...", "/", "\u202E")) assertTrue(SafeFileName.of(empty).isNotBlank())
        assertEquals("Anhang", SafeFileName.of(".."))
        val long = SafeFileName.of("ä😀".repeat(300) + ".pdf")
        assertTrue(long.endsWith(".pdf") && long.encodeToByteArray().size <= 131)
        assertEquals(long, long.encodeToByteArray().decodeToString())
    }
}
