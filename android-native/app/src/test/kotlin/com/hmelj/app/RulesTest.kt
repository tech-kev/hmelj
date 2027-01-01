package com.hmelj.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import com.hmelj.app.data.db.BodyCodec
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.threadKeyOf
import com.hmelj.app.data.mail.MailText
import com.hmelj.app.data.net.WireRow
import com.hmelj.app.sync.toMail
import com.hmelj.app.ui.components.initialsOf
import com.hmelj.app.ui.components.personColorIndex
import com.hmelj.app.ui.components.readableAccountColor
import com.hmelj.app.ui.folders.visibleFolders
import com.hmelj.app.ui.list.MailDates
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.math.roundToInt
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Regeln ohne Datenbank und ohne Oberfläche. */
class RulesTest {
    private val zone = ZoneId.of("Europe/Berlin")

    /** Donnerstag. */
    private val dates = MailDates(LocalDate.of(2026, 12, 31), zone)
    private fun at(text: String) = LocalDateTime.parse(text).atZone(zone).toInstant().toEpochMilli()

    @Test
    fun `Überschriften folgen dem Kalender`() {
        assertEquals("Heute", dates.heading(at("2026-12-31T00:00")))
        assertEquals("Heute", dates.heading(at("2027-02-01T10:00")))
        assertEquals("Gestern", dates.heading(at("2026-12-30T23:59")))
        assertEquals("Diese Woche", dates.heading(at("2026-12-28T08:00")))
        assertEquals("Letzte Woche", dates.heading(at("2026-12-27T08:00")))
        assertEquals("Dezember", dates.heading(at("2026-12-20T08:00")))
        assertEquals("März 2021", dates.heading(at("2021-03-04T08:00")))
    }

    @Test
    fun `Den Platzhalter des Servers für einen fehlenden Betreff zeigt die App nicht`() {
        fun subject(text: String?) = WireRow("INBOX", JsonPrimitive(1), subject = text).toMail().subject
        assertEquals(listOf("", "", "Re: (no subject)"), listOf(subject(null), subject("(no subject)"), subject("Re: (no subject)")))
    }

    @Test
    fun `Zeiten werden mit dem Alter gröber`() {
        assertEquals("09:38", dates.time(at("2026-12-31T09:38")))
        assertEquals("16:24", dates.time(at("2026-12-30T16:24")))
        assertEquals("Di", dates.time(at("2026-12-29T18:40")))
        assertEquals("22.12.", dates.time(at("2026-12-22T18:40")))
        assertEquals("04.03.2021", dates.time(at("2021-03-04T18:40")))
        assertEquals("zurück seit 08:00", dates.returned(at("2026-12-31T08:00")))
        assertEquals("zurück seit gestern", dates.returned(at("2026-12-30T08:00")))
        assertEquals("zurück seit 22.12.", dates.returned(at("2026-12-22T08:00")))
    }

    @Test
    fun `Personen sehen aus wie im Web`() {
        // Vergleichswerte aus avatarColor und avatarInitials in public/js/app.js.
        assertEquals(1, personColorIndex("Nora Stein", "Nora.Stein@post.example"))
        assertEquals(7, personColorIndex("Größe Ümläut", ""))
        assertEquals("NS", initialsOf("Nora Stein", ""))
        assertEquals("LB", initialsOf("", "lena.berger@post.example"))
        assertEquals("AB", initialsOf("„Anna“ (Berlin) GmbH", ""))
        assertEquals("?", initialsOf("...", ""))
    }

    @Test
    fun `Kontofarben tragen weiße Schrift`() {
        val table = mapOf(0xFF0B57D0 to 0xFF0B57D0, 0xFFA142F4 to 0xFFA142F4, 0xFF0F9D58 to 0xFF0C854A, 0xFFE37400 to 0xFFB95E00, 0xFFF6BF26 to 0xFF907016)
        for ((server, app) in table) {
            val color = readableAccountColor(Color(server))
            assertTrue(1.05f / (color.luminance() + .05f) >= 4.5f)
            val expected = Color(app)
            assertEquals((expected.red * 255).roundToInt().toFloat(), color.red * 255, 0.5f)
            assertEquals((expected.green * 255).roundToInt().toFloat(), color.green * 255, 0.5f)
            assertEquals((expected.blue * 255).roundToInt().toFloat(), color.blue * 255, 0.5f)
        }
    }

    @Test
    fun `Ordnerbaum zeigt Kinder nur offen und verliert keine Waisen`() {
        fun folder(path: String, parent: String? = null) = FolderEntity(accountId = "P", path = path, name = path, parentPath = parent, role = null)
        val folders = listOf(folder("A"), folder("A/B", "A"), folder("A/B/C", "A/B"), folder("X/Y", "X"))
        assertEquals(listOf("A" to 0, "A/B" to 1, "A/B/C" to 2, "X/Y" to 0), visibleFolders(folders, emptySet()).map { it.folder.path to it.depth })
        assertEquals(listOf("A", "X/Y"), visibleFolders(folders, setOf("A")).map { it.folder.path })
    }

    @Test
    fun `Unterhaltungen trennen Konten`() {
        assertEquals(threadKeyOf("P", "t1"), threadKeyOf("P", "t1"))
        assertNotEquals(threadKeyOf("P", "t1"), threadKeyOf("B", "t1"))
        assertNotEquals(threadKeyOf("P1", "2"), threadKeyOf("P", "12"))
        assertEquals(100_000, (0 until 100_000).mapTo(HashSet()) { threadKeyOf("P", "<$it@post.example>") }.size)
    }

    @Test
    fun `Texte überstehen das Packen`() {
        for (html in listOf("", "Grüße 👋", "<p>x</p>".repeat(20_000))) assertEquals(html, BodyCodec.unpack(BodyCodec.pack(html)))
        assertTrue(BodyCodec.pack("<p>x</p>".repeat(20_000)).size < 1_000)
    }

    @Test
    fun `Lesbarer Text ohne Technik und Füllzeichen`() {
        assertEquals("Hallo Welt Zeile", MailText.of("<style>p{color:red}</style><p>Hallo\n  Welt</p><div>Zeile</div><script>alert(1)</script>"))
        assertEquals("Rabatt", MailText.of("Ra\u00ADbatt&zwnj;&#847;&nbsp;"))
        assertEquals("a b", MailText.of("<table><tr><td>a</td><td>b</td></tr></table>"))
    }
}
