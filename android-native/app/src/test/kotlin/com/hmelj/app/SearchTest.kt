package com.hmelj.app

import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.search.Period
import com.hmelj.app.data.search.SavedSearch
import com.hmelj.app.data.search.SearchPlanner
import com.hmelj.app.data.search.SearchTerm
import com.hmelj.app.data.search.SearchText
import com.hmelj.app.data.search.SearchWish
import com.hmelj.app.data.search.ServerSearch
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Was zwischen Suchfeld, Datenbank und Server steht. Die Suchsprache selbst prüft SearchSyntaxTest. */
class SearchTest {
    private val day = DateTimeFormatter.ofPattern("dd.MM.yyyy")
    private val accounts = listOf(account("K"), account("B"))
    private val folders = listOf(
        folder(1, "K", "INBOX"), folder(2, "K", "Sent", FolderRole.SENT, "\\Sent"), folder(3, "K", "Trash", FolderRole.TRASH, "\\Trash"), folder(4, "K", "Spam", FolderRole.SPAM, "\\Junk"), folder(5, "K", "Projekte"),
        folder(6, "B", "INBOX"), folder(7, "B", "Gesendet", FolderRole.SENT, "\\Sent"),
    )

    private fun account(id: String) = AccountEntity(id, id, "$id@post.example", 0, 0, "imap")
    private fun folder(id: Long, account: String, path: String, role: String? = null, use: String? = null) = FolderEntity(id, account, path, path, null, role, use)
    private fun plan(text: String, account: String? = null, folder: Long? = null) = SearchPlanner.plan(SearchWish(text, account, folder), accounts, folders)

    @Test
    fun `Auswahlen stehen als Begriffe im Text und ersetzen einander`() {
        val once = SearchText.withFrom("rechnung ", "nora@post.example")
        assertEquals("rechnung from:nora@post.example", once)
        assertEquals("rechnung from:\"Nora Beispiel\"", SearchText.withFrom(once, "Nora \"Beispiel\""))
        assertEquals("rechnung", SearchText.withFrom(once, null))
        assertEquals("-from:amt rechnung from:nora", SearchText.withFrom("-from:amt from:paul rechnung", "nora"))
        val week = SearchText.withPeriod("rechnung after:2026-01-01 before:2026-02-01", Period.WEEK)
        assertEquals("rechnung newer_than:7d", week)
        assertEquals("rechnung after:2026-12-01 before:2026-12-24", SearchText.withDays(week, LocalDate.of(2026, 12, 1), LocalDate.of(2026, 12, 24)))
    }

    @Test
    fun `Der Zeitraum sagt, was im Text steht`() {
        fun label(text: String) = SearchText.periodLabel(text, day::format)
        assertNull(label("rechnung"))
        assertNull(label("-after:2026-01-01"))
        for (period in Period.entries) assertEquals(period.label, label("x ${period.term}"))
        assertEquals("01.12.2026 bis 24.12.2026", label("after:2026-12-01 before:24.12.2026"))
        assertEquals("Ab 01.12.2026", label("after:2026-12-01"))
        assertEquals("Bis 01.12.2026", label("before:2026-12-01"))
        assertEquals("Zeitraum", label("newer_than:3w"))
    }

    @Test
    fun `Ein angefangener Begriff sucht noch nichts`() {
        assertEquals("rechnung", SearchText.finished("rechnung from:"))
        assertEquals("rechnung", SearchText.finished("rechnung -in:\""))
        assertEquals("rechnung from:x", SearchText.finished("rechnung from:x"))
        assertEquals("mfrom:", SearchText.finished("mfrom:"))
        assertNull(plan("from:"))
        assertNull(plan("a"))
        assertNotNull(plan("ab"))
        assertNotNull(plan("from:a"))
        assertNotNull(plan("is:unread"))
    }

    @Test
    fun `Ohne Ordner sucht die App ueberall ausser in Papierkorb und Spam`() {
        val all = plan("rechnung")!!
        assertEquals(setOf(1L, 2L, 5L, 6L, 7L), all.spec.folderIds.toSet())
        assertTrue(all.sparesBins)
        assertEquals(setOf(1L, 2L, 5L), plan("rechnung", "K")!!.spec.folderIds.toSet())
        assertEquals(listOf(5L), plan("rechnung", "K", 5)!!.spec.folderIds)
        val bins = plan("rechnung in:anywhere")!!
        assertEquals((1L..7L).toSet(), bins.spec.folderIds.toSet())
        assertFalse(bins.sparesBins)
        assertEquals(listOf(SearchTerm(null, "rechnung")), bins.spec.terms)
        // Steht ein Ordner im Text, gilt er, auch wenn daneben ein anderer gewählt war.
        assertEquals(listOf(2L), plan("rechnung in:sent", "K", 5)!!.spec.folderIds)
    }

    @Test
    fun `Einen Ordner, den es nur in einem Konto gibt, darf man in allen suchen`() {
        val some = plan("in:projekte")!!
        assertEquals(listOf(5L), some.spec.folderIds)
        assertEquals(emptyList<String>(), some.unknown)
        val none = plan("rechnung in:gartenbau")!!
        assertEquals(listOf("gartenbau"), none.unknown)
        assertEquals(listOf(SearchSpec.NOWHERE), none.spec.folderIds)
        // Vor dem ersten Abgleich gibt es noch keine Ordner, aber vielleicht schon Mails.
        assertEquals(emptyList<Long>(), SearchPlanner.plan(SearchWish("rechnung"), accounts, emptyList())!!.spec.folderIds)
    }

    @Test
    fun `Eine gemerkte Suche meint am Desktop und in der App dasselbe`() {
        val here = SavedSearch.of(SearchWish("rechnung", withAttachment = true, unread = true), " Rechnungen ", null)
        assertEquals("rechnung has:attachment in:all", here.query)
        assertEquals("Rechnungen", here.name)
        assertTrue(here.unreadOnly)
        assertEquals(here.query, here.wording)
        val inFolder = SavedSearch.of(SearchWish("rechnung", "K", 5), "x", "Projekte")
        assertEquals("rechnung", inFolder.query)
        assertEquals("Projekte", inFolder.folder)
        assertEquals("rechnung in:sent", SavedSearch.of(SearchWish("rechnung in:sent"), "x", null).query)
        // Vom Desktop: ohne Ordner ist dort der Posteingang gemeint.
        assertEquals("miete is:starred in:inbox", SavedSearch("1", "x", "miete", flaggedOnly = true).wording)
        assertEquals("miete", SavedSearch("1", "x", "miete", "K", "Projekte").wording)
    }

    @Test
    fun `Der Server sucht mit den Tagen des Handys und in denselben Ordnern`() {
        val zone = ZoneId.of("Europe/Berlin")
        val query = ServerSearch.query(SearchWish("rechnung after:2026-12-01 -before:2026-12-24 from:"), null, 0, zone)
        assertEquals("rechnung after:@1796079600000 -before:@1798153200000 in:all", query)
        assertEquals("rechnung in:\"Projekte/2026\"", ServerSearch.query(SearchWish("rechnung"), "Projekte/2026", 0, zone))
        assertEquals("api/unified/inbox?q=rechnung%20in%3Aall&stream=1&pageSize=500&scope=account", ServerSearch.path(SearchWish("rechnung"), null))
        assertEquals("api/messages/INBOX?account=K&q=x%20in%3Aspam&stream=1&pageSize=500&scope=account&unread=1", ServerSearch.path(SearchWish("x in:spam", "K", unread = true), null))
        // Nach Anhängen allein soll er nicht jede Mail einzeln lesen.
        assertFalse("scope=account" in ServerSearch.path(SearchWish("filetype:pdf"), null))
        assertTrue("scope=account" in ServerSearch.path(SearchWish("filetype:pdf miete"), null))
    }

    // Antworten, die in Zeilen kommen

    private val web = MockWebServer()
    private fun serve(answer: (RecordedRequest) -> MockResponse) {
        web.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = answer(request)
        }
        web.start()
    }

    @After
    fun close() = web.close()

    private fun stream(onPart: (String) -> Unit = {}) = runBlocking { ServerClient(web.url("/")).stream("api/x") { onPart(it["total"].toString()) } }

    @Test
    fun `Zwischenstaende kommen einzeln, das Ende zaehlt`() {
        serve { MockResponse.Builder().body("{\"partial\":true,\"total\":1}\n\n{\"partial\":true,\"total\":2}\n{\"total\":3}\n").build() }
        val parts = ArrayList<String>()
        val result = stream { parts += it } as ServerResult.Success
        assertEquals(listOf("1", "2"), parts)
        assertEquals("3", result.value["total"].toString())
    }

    @Test
    fun `Ein Fehler in der letzten Zeile ist einer, ein Abriss auch`() {
        serve { MockResponse.Builder().body(if (it.url.encodedPath == "/api/x") "{\"partial\":true}\n{\"error\":\"x\",\"code\":\"y\",\"status\":502}\n" else "{\"partial\":true}\n").build() }
        assertEquals(ServerResult.Rejected(502, "y", null), stream())
        assertEquals(ServerResult.Offline, runBlocking { ServerClient(web.url("/")).stream("api/abriss") { } })
    }

    @Test
    fun `Wer nicht mehr wartet, legt auf`() = runBlocking {
        serve { MockResponse.Builder().body("{\"total\":3}\n").headersDelay(20, TimeUnit.SECONDS).build() }
        val job = launch(Dispatchers.IO) { ServerClient(web.url("/")).stream("api/x") { } }
        delay(300)
        val start = System.nanoTime()
        job.cancelAndJoin()
        assertTrue(System.nanoTime() - start < 5_000_000_000)
    }
}
