package com.hmelj.app

import android.content.Context
import androidx.room.useWriterConnection
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.FakeServer.Row
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OfflineScope
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.data.storage.OfflineStatusReader
import com.hmelj.app.sync.AccountSync
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.LoadOutcome
import com.hmelj.app.sync.SyncOutcome
import java.io.File
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.minutes
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonArray
import mockwebserver3.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Texte und Anhänge aufs Handy laden, gegen einen nachgestellten Server. */
@RunWith(RobolectricTestRunner::class)
class ContentLoaderTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val server = FakeServer()
    private val db = HmeljDatabase.inMemory(context)
    private val mails = MailRepository(db)
    private val files = FileStore(context)
    private val client by lazy { ServerClient(server.web.url("/")) }
    private var free = Long.MAX_VALUE
    private var wifi = true
    private var wantsAll = true
    private var clock = NOW

    @Before
    fun setUp() = runBlocking {
        server.web.start()
        db.accounts().upsert(listOf(AccountEntity("K", "K", "k@post.example", 0, 0, AccountKind.IMAP)))
        server.folder("INBOX", specialUse = "\\Inbox")
        server.folder("Trash", specialUse = "\\Trash")
        server.folder("Archiv")
        // Die neueste Mail liegt im Papierkorb, die älteste im Posteingang.
        for (i in 1..3) server.put(Row("INBOX", i, "in$i", "Eingang $i", date = NOW - 400.days.inWholeMilliseconds + i))
        for (i in 1..3) server.put(Row("Archiv", i, "a$i", "Archiv $i", date = NOW - 20.days.inWholeMilliseconds + i))
        server.put(Row("Trash", 1, "t1", "Weg", date = NOW - 1))
        assertEquals(SyncOutcome.DONE, AccountSync(db, { client }, now = { NOW }).sync("K"))
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private fun loader() = ContentLoader(db, mails, files, { client }, { wifi }, { wantsAll }, { free }, { clock })

    private suspend fun idOf(messageId: String) = db.mails().byMessageId("K", messageId).single().id

    private suspend fun status() = OfflineStatusReader(db, files) { clock }.read()

    @Test
    fun `Posteingang zuerst, Papierkorb zuletzt, jeweils neueste zuerst`() = runBlocking {
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(listOf("INBOX" to 3, "INBOX" to 2, "INBOX" to 1, "Archiv" to 3, "Archiv" to 2, "Archiv" to 1, "Trash" to 1), server.bodies)
        assertEquals("<p>Text INBOX 2</p>", mails.body(idOf("in2")).first())
        assertEquals(0, status().missing)
        assertEquals(7, status().stored)
        // Was da ist, wird nicht noch einmal geholt.
        server.bodies.clear()
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertTrue(server.bodies.isEmpty())
    }

    @Test
    fun `Nach einem Abbruch an jeder Stelle geht es dort weiter`() = runBlocking {
        for (broken in listOf(FakeServer.HANG_UP, FakeServer.CUT_OFF, MockResponse(code = 502, body = "Proxy"))) {
            mails.removeBodies("K", Long.MAX_VALUE)
            server.requests.clear()
            var failures = 0
            server.fault = { n -> broken.takeIf { n % 2 == 1 }?.also { failures++ } }
            var rounds = 0
            while (loader().loadAll() != LoadOutcome.DONE) check(++rounds < 20) { "Nie fertig geworden" }
            assertTrue(failures > 0)
            assertEquals(0, status().missing)
        }
    }

    @Test
    fun `Ungültige Sitzung und voller Speicher halten an und löschen nichts`() = runBlocking {
        server.fault = { MockResponse(code = 401) }
        assertEquals(LoadOutcome.SIGNED_OUT, loader().loadAll())
        server.fault = { null }
        server.bodies.clear()
        free = ContentLoader.MIN_FREE_BYTES - 1
        assertEquals(LoadOutcome.FULL, loader().loadAll())
        assertTrue(server.bodies.isEmpty())
        assertEquals(7, status().missing)
        assertEquals(7, status().total)
    }

    @Test
    fun `Eine am Server verschwundene Mail hält die übrigen nicht auf`() = runBlocking {
        server.mails -= "INBOX" to 2
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(6, status().stored)
        assertNull(mails.body(idOf("in2")).first())
    }

    @Test
    fun `Ist nur der Mailserver weg, gilt kein Text als unladbar`() = runBlocking {
        server.fault = { MockResponse(code = 503, body = """{"error":"x","code":"try-again"}""") }
        repeat(6) { assertEquals(LoadOutcome.OFFLINE, loader().loadAll()) }
        server.fault = { null }
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(0, status().missing)
    }

    @Test
    fun `Ein Ausfall des Mailservers kostet keinen Versuch, auch nicht nach Stunden`() = runBlocking {
        for (loadedBefore in listOf(false, true)) {
            if (loadedBefore) loader().loadNow(idOf("in1"))
            server.mailServerDown = true
            repeat(8) {
                assertEquals(LoadOutcome.OFFLINE, loader().loadAll())
                clock += 30 * 60_000
            }
            assertEquals(if (loadedBefore) 6 else 7, status().missing)
            server.mailServerDown = false
        }
        // Danach geht es sofort weiter, nicht erst nach einer Wartezeit.
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(7, status().stored)
    }

    @Test
    fun `Ein gestörtes Konto hält die übrigen nicht auf`() = runBlocking {
        db.accounts().upsert(listOf(AccountEntity("L", "L", "l@post.example", 0, 1, AccountKind.IMAP)))
        server.accounts = listOf("K", "L")
        // Genug neuere Mails im gestörten Konto, um jede Auswahl der neuesten allein zu füllen.
        server.folder("Viel")
        for (i in 1..250) server.put(Row("Viel", i, "v$i", "Viel $i", date = NOW - 10.days.inWholeMilliseconds + i))
        attach("Archiv", 1, """[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":12}]""")
        for (account in listOf("K", "L")) assertEquals(SyncOutcome.DONE, AccountSync(db, { client }, now = { NOW }).sync(account))
        db.useWriterConnection { it.usePrepared("UPDATE mail SET date = date + 1000000 WHERE accountId = 'L'") { row -> row.step() } }
        suspend fun stored(account: String) = db.useWriterConnection { it.usePrepared("SELECT COUNT(*) FROM mail WHERE bodyState = 1 AND accountId = '$account'") { row -> row.step(); row.getLong(0) } }
        server.accountsDown += "L"
        assertEquals(LoadOutcome.OFFLINE, loader().loadAll())
        assertEquals(257L, stored("K"))
        assertEquals(0L, stored("L"))
        assertNotNull(db.mails().attachment(idOf("a1"), 0)!!.storedPath)
        server.accountsDown.clear()
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(257L, stored("L"))
    }

    @Test
    fun `Nennt der Server den Grund, zählt nur eine wirklich unlesbare Mail als Versuch`() = runBlocking {
        server.modern = true
        // Nach einer, die ankam, sähe es ohne Grund nach einer unlesbaren aus.
        loader().loadNow(idOf("in1"))
        server.accountsDown += "K"
        assertEquals(LoadOutcome.OFFLINE, loader().loadAll())
        assertEquals(6, status().missing)
        // Der Server musste nicht noch einmal gefragt werden, ob er überhaupt geht.
        assertEquals(1, server.bodies.count { it == "INBOX" to 1 })
        server.accountsDown.clear()
        server.unreadable += "INBOX" to 2
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(6, status().stored)
        assertEquals(1, db.mails().byId(idOf("in2"))!!.bodyAttempts)
    }

    @Test
    fun `Eine Mail, die immer später kommen soll, hält das Konto nicht auf`() = runBlocking {
        server.modern = true
        attach("Archiv", 1, """[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":12}]""")
        server.slow += "INBOX" to 2
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(6, status().stored)
        assertNotNull("Auch die Anhänge laden", db.mails().attachment(idOf("a1"), 0)!!.storedPath)
        // Ab jetzt ist sie die einzige gefragte, und der Server antwortet mit 503.
        val asked = ArrayList<Int>()
        repeat(9) {
            clock += 2.minutes.inWholeMilliseconds
            server.bodies.clear()
            assertEquals(LoadOutcome.DONE, loader().loadAll())
            asked += server.requests.takeLast(3).count { "INBOX/bodies" in it }.coerceAtMost(1)
        }
        assertTrue("Die Pausen werden lang: $asked", asked.take(2).all { it == 1 } && db.mails().byId(idOf("in2"))!!.let { it.bodyAttempts in 3..6 && it.bodyRetryAt > clock })
        server.slow.clear()
        clock += 1.days.inWholeMilliseconds
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(7, status().stored)
    }

    @Test
    fun `Lehnt der Mailserver die Anmeldung ab, ruht nur dieses Konto bis zur genannten Zeit`() = runBlocking {
        db.accounts().upsert(listOf(AccountEntity("L", "L", "l@post.example", 0, 1, AccountKind.IMAP)))
        server.accounts = listOf("K", "L")
        assertEquals(SyncOutcome.DONE, AccountSync(db, { client }, now = { NOW }).sync("L"))
        suspend fun stored(account: String) = db.useWriterConnection { it.usePrepared("SELECT COUNT(*) FROM mail WHERE bodyState = 1 AND accountId = '$account'") { row -> row.step(); row.getLong(0) } }
        server.loginRejected["L"] = 900
        val loader = loader()
        assertEquals(LoadOutcome.OFFLINE, loader.loadAll())
        assertEquals(7L to 0L, stored("K") to stored("L"))
        val before = server.requests.size
        clock += 14.minutes.inWholeMilliseconds
        assertEquals(LoadOutcome.OFFLINE, loader.loadAll())
        assertEquals("Vorher wird nicht gefragt", before, server.requests.size)
        server.loginRejected.clear()
        clock += 2.minutes.inWholeMilliseconds
        assertEquals(LoadOutcome.DONE, loader.loadAll())
        assertEquals(7L, stored("L"))
    }

    @Test
    fun `Mitten in der Antwort abgelehnt, gilt die Pause und zählt bei keiner Mail`() = runBlocking {
        server.modern = true
        server.rejectsAfter = 1
        val loader = loader()
        assertEquals(LoadOutcome.OFFLINE, loader.loadAll())
        assertTrue("Was ankam, ist gespeichert", status().stored in 1..3)
        val before = server.requests.size
        clock += 1.minutes.inWholeMilliseconds
        assertEquals(LoadOutcome.OFFLINE, loader.loadAll())
        assertEquals("Vorher wird nicht gefragt", before, server.requests.size)
        server.rejectsAfter = null
        clock += 2.minutes.inWholeMilliseconds
        assertEquals(LoadOutcome.DONE, loader.loadAll())
        assertEquals("Keine Mail musste ihretwegen länger warten", 7, status().stored)
    }

    @Test
    fun `Viele Bilder einer Mail kosten bei falschem Passwort höchstens drei Anmeldungen`() = runBlocking {
        attach("Archiv", 1, (0 until 12).joinToString(",", "[", "]") { """{"index":$it,"filename":"$it.png","contentType":"image/png","size":12}""" })
        val loader = loader()
        loader.loadNow(idOf("a1"))
        server.fileMs = 100
        server.loginRejected["K"] = 900
        val before = server.requests.size
        val outcomes = (0 until 12).map { async(Dispatchers.IO) { loader.loadAttachment(idOf("a1"), it) } }.awaitAll()
        assertEquals(setOf(LoadOutcome.OFFLINE), outcomes.toSet())
        assertEquals(3, server.requests.size - before)
    }

    @Test
    fun `Passt die Nummerierung eines Anhangs nicht mehr, kommt erst der Abgleich`() = runBlocking {
        server.modern = true
        attach("Archiv", 1, """[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":12}]""")
        val id = idOf("a1")
        loader().loadNow(id)
        server.renumber("Archiv") { it + 10 }
        assertEquals(LoadOutcome.STALE, loader().loadAttachment(id, 0))
        assertTrue(server.files.isEmpty())
        assertEquals(SyncOutcome.DONE, AccountSync(db, { client }, now = { clock }).sync("K"))
        assertEquals(LoadOutcome.DONE, loader().loadAttachment(id, 0))
    }

    @Test
    fun `Eine unlesbare Mail hält nichts auf und kommt später wieder dran`() = runBlocking {
        server.unreadable += "INBOX" to 1
        server.unreadable += "Trash" to 1
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(5, status().stored)
        assertEquals(0, status().missing)
        server.bodies.clear()
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertTrue(server.bodies.isEmpty())
        // Zweimal nach Minuten, danach täglich, ohne Ende.
        for (pause in listOf(11.minutes, 11.minutes, 25.hours, 25.hours, 25.hours, 25.hours)) {
            clock += pause.inWholeMilliseconds
            assertEquals(LoadOutcome.DONE, loader().loadAll())
        }
        assertEquals(6, server.bodies.count { it == "INBOX" to 1 })
        server.unreadable.clear()
        clock += 25.hours.inWholeMilliseconds
        loader().loadAll()
        assertEquals(7, status().stored)
    }

    @Test
    fun `Nach einer unbemerkten Neunummerierung steht nie ein fremder Text unter einer Mail`() = runBlocking {
        for (known in listOf(true, false)) {
            db.useWriterConnection { it.usePrepared("UPDATE folder SET uidValidity = " + (if (known) "'1'" else "NULL")) { row -> row.step() } }
            mails.removeBodies("K", Long.MAX_VALUE)
            // Aus 1, 2, 3 wird 3, 2, 1: Jede Nummer gibt es noch, zwei gehören anderen Mails.
            server.renumber("INBOX") { 4 - it }
            assertEquals(LoadOutcome.STALE, loader().loadAll())
            assertNull(mails.body(idOf("in1")).first())
            assertNull(mails.body(idOf("in3")).first())
            assertEquals(SyncOutcome.DONE, AccountSync(db, { client }, now = { clock }).sync("K"))
            clock += 5.minutes.inWholeMilliseconds
            assertEquals(LoadOutcome.DONE, loader().loadAll())
            for (id in listOf("in1", "in3")) {
                val uid = server.mails.values.single { it.messageId == id }.uid
                assertEquals("<p>Text INBOX $uid</p>", mails.body(idOf(id)).first())
            }
            // Für die zweite Runde wieder ein Stand, den die App kennt.
            assertEquals(7, status().stored)
        }
    }

    @Test
    fun `Ohne Server verbraucht kein Anhang seine Versuche`() = runBlocking {
        attach("Archiv", 1, """[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":12}]""")
        attach("Archiv", 2, """[{"index":0,"filename":"b.pdf","contentType":"application/pdf","size":12}]""")
        server.fault = { if ("attachment" in server.requests.last()) FakeServer.CUT_OFF else null }
        // Der Server ist da, nur diese Dateien nicht: aufgeschoben, eine nach der anderen.
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(1, db.mails().attachment(idOf("a1"), 0)!!.attempts)
        db.mails().retryEverything()
        server.fault = { FakeServer.CUT_OFF }
        repeat(10) { loader().loadRecent() }
        assertEquals(0, db.mails().attachment(idOf("a1"), 0)!!.attempts)
        server.fault = { null }
        loader().loadRecent()
        assertNotNull(db.mails().attachment(idOf("a1"), 0)!!.storedPath)
        assertNotNull(db.mails().attachment(idOf("a2"), 0)!!.storedPath)
    }

    @Test
    fun `Ein Anhang aus einer anderen Mail wird nicht gespeichert`() = runBlocking {
        attach("Archiv", 1, """[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":99}]""")
        val id = idOf("a1")
        loader().loadNow(id)
        // Größe passt nicht, aber die Mail ist dieselbe: Mancher Mailserver nennt die Größe nur ungefähr.
        assertEquals(LoadOutcome.DONE, loader().loadAttachment(id, 0))
        db.mails().attachmentStored(id, 0, null)
        server.renumber("Archiv") { 4 - it }
        assertEquals(LoadOutcome.STALE, loader().loadAttachment(id, 0))
        assertNull(db.mails().attachment(id, 0)!!.storedPath)
    }

    @Test
    fun `Ein volles Handy beendet das Laden, nicht die App`() = runBlocking {
        limitSpace(db)
        server.padding = (1..60_000).joinToString(" ") { "$it" }
        assertEquals(LoadOutcome.FULL, loader().loadAll())
        assertEquals(LoadOutcome.FULL, loader().loadRecent())
        assertEquals(7, status().total)
    }

    @Test
    fun `Namen von Anhängen findet die Suche, sobald der Text da ist`() = runBlocking {
        attach("Archiv", 1, """[{"index":0,"filename":"Mietvertrag.pdf","contentType":"application/pdf","size":12}]""")
        loader().loadAll()
        suspend fun found() = mails.searchPage(SearchSpec(SearchIndex.terms("mietvertrag")), null, 10).map { it.subject }
        assertEquals(listOf("Archiv 1"), found())
        // Ein neuer Betreff trägt die Zeile neu ein, die Namen bleiben.
        server.put(Row("Archiv", 1, "a1", "Anders", date = NOW - 20.days.inWholeMilliseconds + 1))
        AccountSync(db, { client }, now = { NOW }).sync("K")
        assertEquals(listOf("Anders"), found())
    }

    @Test
    fun `Umfang je Konto`() = runBlocking {
        db.accounts().setOfflineScope("K", OfflineScope.YEAR)
        assertEquals(4, status().total)
        loader().loadAll()
        assertEquals(setOf("Archiv", "Trash"), server.bodies.map { it.first }.toSet())
        assertEquals(0, status().missing)
    }

    @Test
    fun `Neue Mails kommen in jedem Netz mit Text, der Rest wartet auf die Zustimmung`() = runBlocking {
        wifi = false
        wantsAll = false
        loader().loadRecent()
        assertEquals(listOf("Trash" to 1), server.bodies)
        assertTrue(server.files.isEmpty())
    }

    private fun attach(folder: String, uid: Int, json: String) {
        server.attachments[folder to uid] = ServerJson.parseToJsonElement(json).jsonArray
    }

    @Test
    fun `Junge Anhänge von selbst, alte beim Antippen`() = runBlocking {
        val pdf = """[{"index":2,"filename":"a.pdf","contentType":"application/pdf","size":12}]"""
        attach("INBOX", 1, pdf)
        attach("Archiv", 1, pdf)
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(listOf(listOf("Archiv", "1", "attachment", "2")), server.files)
        val old = idOf("in1")
        assertNull(db.mails().attachment(old, 2)!!.storedPath)
        assertEquals(LoadOutcome.DONE, loader().loadAttachment(old, 2))
        assertEquals("Inhalt von 2", File(db.mails().attachment(old, 2)!!.storedPath!!).readText())
        // Ein zweites Antippen findet die Datei vor.
        server.files.clear()
        loader().loadAttachment(old, 2)
        assertTrue(server.files.isEmpty())
    }

    @Test
    fun `Ein abgebrochener Anhang hinterlässt keine halbe Datei`() = runBlocking {
        attach("Archiv", 1, """[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":12}]""")
        val id = idOf("a1")
        assertEquals(LoadOutcome.DONE, loader().loadNow(id))
        server.fault = { FakeServer.CUT_OFF }
        assertEquals(LoadOutcome.OFFLINE, loader().loadAttachment(id, 0))
        assertNull(db.mails().attachment(id, 0)!!.storedPath)
        assertFalse(files.target(id, 0).exists())
        assertFalse(files.partial(id, 0).exists())
    }

    private companion object {
        const val NOW = 1_800_000_000_000L
    }
}

/** Ab jetzt ist kein Platz mehr für eine einzige neue Seite. */
suspend fun limitSpace(db: HmeljDatabase) = db.useWriterConnection { connection ->
    val pages = connection.usePrepared("PRAGMA page_count") { it.step(); it.getLong(0) }
    connection.usePrepared("PRAGMA max_page_count = $pages") { it.step() }
    Unit
}
