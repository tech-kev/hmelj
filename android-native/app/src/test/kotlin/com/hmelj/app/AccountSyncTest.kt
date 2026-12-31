package com.hmelj.app

import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.sync.AccountSync
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.FakeServer.Row
import kotlin.random.Random
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Der Abgleich gegen einen nachgestellten Server, mit Abbrüchen an jeder Stelle. */
@RunWith(RobolectricTestRunner::class)
class AccountSyncTest {
    private val server = FakeServer()
    private lateinit var db: HmeljDatabase
    private val client by lazy { ServerClient(server.web.url("/")) }

    @Before
    fun setUp() {
        server.web.start()
        fresh()
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private fun fresh(kind: String = AccountKind.IMAP) {
        if (::db.isInitialized) db.close()
        db = HmeljDatabase.inMemory(ApplicationProvider.getApplicationContext())
        runBlocking { db.accounts().upsert(listOf(AccountEntity("K", "K", "k@post.example", 0, 0, kind))) }
    }

    /** Jeder Aufruf ist wie ein Neustart der App: Nur die Datenbank bleibt. */
    private suspend fun sync(pageSize: Int = 3) = AccountSync(db, { client }, pageSize = pageSize, now = { NOW }).sync("K")

    private suspend fun untilDone(): Int {
        repeat(200) { if (sync() == SyncOutcome.DONE) return it }
        error("Nie fertig geworden")
    }

    private suspend fun onPhone(): Set<String> = db.folders().ofAccount("K").flatMap { folder ->
        db.mails().addressesIn(folder.id).map { "${folder.path}/${it.uid}/${db.mails().byId(it.mailId)!!.subject}/${db.mails().byId(it.mailId)!!.seen}" }
    }.toSet()

    private fun onServer() = server.mails.values.map { "${it.folder}/${it.uid}/${it.subject}/${it.seen}" }.toSet()

    private fun fill() {
        server.folder("INBOX", specialUse = "\\Inbox")
        server.folder("Trash", specialUse = "\\Trash")
        server.folder("Archiv")
        server.folder("Leer")
        for (i in 1..7) server.put(Row("INBOX", i, "in$i", "Eingang $i", seen = i % 2 == 0))
        for (i in 1..5) server.put(Row("Archiv", i, "a$i", "Archiv $i"))
        server.put(Row("Trash", 1, "t1", "Weg"))
    }

    @Test
    fun `Erster Bezug holt alles, Posteingang zuerst und Papierkorb zuletzt`() = runBlocking {
        fill()
        assertEquals(SyncOutcome.DONE, sync())
        assertEquals(onServer(), onPhone())
        val state = db.accounts().sync("K")!!
        assertNull(state.fullFolders)
        assertEquals("inbox", db.folders().ofAccount("K").single { it.path == "INBOX" }.role)
        assertEquals("Papierkorb", db.folders().ofAccount("K").single { it.path == "Trash" }.name)
        // Danach fragt sie nur noch nach Änderungen.
        server.requests.clear()
        assertEquals(SyncOutcome.DONE, sync())
        assertEquals(1, server.requests.size)
        assertEquals(state.cursor, db.accounts().sync("K")!!.cursor)
    }

    /** Alles, was einem Postfach geschehen kann. */
    private fun turmoil() {
        server.put(Row("INBOX", 8, "in8", "Eingang 8", seen = false))
        server.put(server.mails.getValue("INBOX" to 1).copy(seen = true))
        server.remove("INBOX", 2)
        server.move("INBOX", 3, "Archiv", 6)
        server.rename("Archiv", "Ablage")
        server.renumber("INBOX") { it + 1 }
        server.drop("Leer")
        server.folder("Wieder da")
        // Seine Zeilen stehen nicht im Protokoll, die App muss sie nachholen.
        for (i in 1..4) server.mails["Wieder da" to i] = Row("Wieder da", i, "w$i", "Alt $i")
    }

    @Test
    fun `Änderungen, umbenannte, neu nummerierte und verschwundene Ordner`() = runBlocking {
        fill()
        sync()
        val moved = db.mails().byMessageId("K", "in3").single().id
        MailRepository(db).storeBody(moved, "<p>Text</p>", "Text", emptyList(), NOW)
        turmoil()
        assertEquals(SyncOutcome.DONE, sync())
        assertEquals(onServer(), onPhone())
        assertEquals("<p>Text</p>", MailRepository(db).body(moved).first())
        assertEquals(setOf("INBOX", "Trash", "Ablage", "Wieder da"), db.folders().ofAccount("K").map { it.path }.toSet())
    }

    /** Lässt die Antwort Nummer n einmal ausfallen, für jedes n, bis der Ablauf ohne Ausfall durchläuft. */
    private fun everywhere(broken: MockResponse, expected: SyncOutcome) = runBlocking {
        fill()
        var at = 0
        do {
            at++
            fresh()
            server.mails.clear()
            server.folders.clear()
            server.newDatabase()
            fill()
            var failed = 0
            server.requests.clear()
            server.fault = { n -> broken.takeIf { n == at }?.also { failed++ } }
            var changed = false
            repeat(4) {
                val before = failed
                val outcome = sync()
                assertEquals("Anfrage $at", if (failed > before) expected else SyncOutcome.DONE, outcome)
                if (outcome == SyncOutcome.DONE && !changed) {
                    turmoil()
                    changed = true
                }
            }
            assertEquals("Anfrage $at", onServer(), onPhone())
        } while (failed > 0)
        assertTrue("Der Ablauf hat mehrere Seiten", at > 12)
    }

    @Test
    fun `Verbindung bricht an jeder Stelle ab`() = everywhere(FakeServer.HANG_UP, SyncOutcome.OFFLINE)

    @Test
    fun `Antwort bricht an jeder Stelle mittendrin ab`() = everywhere(FakeServer.CUT_OFF, SyncOutcome.OFFLINE)

    @Test
    fun `Fehler 502 an jeder Stelle`() = everywhere(MockResponse.Builder().code(502).body("<html>").build(), SyncOutcome.OFFLINE)

    @Test
    fun `Fehler 500 an jeder Stelle`() = everywhere(MockResponse.Builder().code(500).body("{\"error\":\"x\"}").build(), SyncOutcome.OFFLINE)

    @Test
    fun `Sitzung läuft an jeder Stelle ab, nichts geht verloren`() =
        everywhere(MockResponse.Builder().code(401).body("{\"error\":\"x\"}").build(), SyncOutcome.SIGNED_OUT)

    @Test
    fun `Prozess endet an beliebigen Stellen`() = runBlocking {
        fill()
        var changed = false
        repeat(60) { round ->
            // Auch mitten im Schreiben: Abgebrochen wird nach zufälliger Zeit, die Transaktion rollt zurück.
            val job = launch(kotlinx.coroutines.Dispatchers.Default) { sync(pageSize = 1) }
            delay(Random(round).nextLong(0, 60))
            job.cancelAndJoin()
            if (round == 30 && !changed) {
                untilDone()
                turmoil()
                changed = true
            }
        }
        untilDone()
        assertEquals(onServer(), onPhone())
    }

    @Test
    fun `Dieselbe Seite zweimal ändert nichts`() = runBlocking {
        fill()
        sync()
        val before = db.accounts().sync("K")!!
        turmoil()
        sync()
        val after = onPhone()
        val mails = db.mails().byMessageId("K", "in3").single().id
        // Der Stand ging verloren, die Daten nicht: Alles kommt noch einmal.
        db.accounts().upsertSync(before)
        assertEquals(SyncOutcome.DONE, sync())
        assertEquals(after, onPhone())
        assertEquals(mails, db.mails().byMessageId("K", "in3").single().id)
    }

    @Test
    fun `Neue Datenbank am Server führt zum ganzen Vergleich, Texte bleiben`() = runBlocking {
        fill()
        sync()
        val id = db.mails().byMessageId("K", "a2").single().id
        MailRepository(db).storeBody(id, "<p>A</p>", "A", emptyList(), NOW)
        // In der Zwischenzeit ging manches am Protokoll vorbei.
        server.mails -= "INBOX" to 5
        server.mails["Archiv" to 2] = server.mails.getValue("Archiv" to 2).copy(subject = "Anders")
        server.newDatabase()
        assertEquals(SyncOutcome.DONE, sync())
        assertEquals(onServer(), onPhone())
        assertEquals("<p>A</p>", MailRepository(db).body(id).first())
    }

    @Test
    fun `Während des ganzen Vergleichs bleibt alles sichtbar`() = runBlocking {
        fill()
        sync()
        val before = onPhone().size
        server.newDatabase()
        server.requests.clear()
        server.fault = { n -> FakeServer.HANG_UP.takeIf { n == 4 } }
        assertEquals(SyncOutcome.OFFLINE, sync())
        assertEquals(before, onPhone().size)
        assertEquals(SyncOutcome.DONE, sync())
        assertEquals(onServer(), onPhone())
    }

    @Test
    fun `Kennt der Server seine Ordner noch nicht, bleibt alles stehen`() = runBlocking {
        fill()
        sync()
        val before = onPhone()
        server.newDatabase()
        server.ready = false
        server.folders.clear()
        assertEquals(SyncOutcome.NOT_READY, sync())
        assertEquals(before, onPhone())
        assertEquals("aaaaaaaaaaaaaaaa", db.accounts().sync("K")!!.cursor!!.substringBefore('.'))
    }

    @Test
    fun `Ordner, den der Server noch einliest, verliert nichts`() = runBlocking {
        fill()
        sync()
        server.folders.getValue("Archiv").rows = "pending"
        server.renumber("Archiv") { it + 100 }
        server.mails.keys.filter { it.first == "Archiv" && it.second > 102 }.forEach { server.mails -= it }
        server.changed("Archiv")
        sync()
        assertEquals(5, db.mails().addressesIn(db.folders().ofAccount("K").single { it.path == "Archiv" }.id).size)
        server.folders.getValue("Archiv").rows = "complete"
        server.changed("Archiv")
        sync()
        assertEquals(onServer(), onPhone())
    }

    @Test
    fun `Entzogenes Konto und fremde Fehler`() = runBlocking {
        fill()
        sync()
        val before = onPhone()
        server.accounts = emptyList()
        assertEquals(SyncOutcome.GONE, sync())
        server.accounts = listOf("K")
        server.fault = { MockResponse.Builder().code(404).body("{\"error\":\"x\"}").build() }
        assertEquals(SyncOutcome.UNSUPPORTED, sync())
        server.fault = { MockResponse.Builder().code(404).body("<html>").build() }
        assertEquals(SyncOutcome.OFFLINE, sync())
        assertEquals(before, onPhone())
    }

    @Test
    fun `Gmail-Labels füllen Ordner ohne eigene Zeilen`() = runBlocking {
        fresh(AccountKind.GMAIL)
        server.folder("INBOX", specialUse = "\\Inbox")
        server.folder("[Gmail]/Alle Nachrichten", specialUse = "\\All")
        server.folder("[Gmail]/Markiert", rows = "none", specialUse = "\\Flagged")
        server.folder("[Gmail]/Wichtig", rows = "none", specialUse = "\\Important")
        server.folder("Projekte", rows = "none")
        val all = "[Gmail]/Alle Nachrichten"
        server.put(Row("INBOX", 1, "m1", "Eins"))
        server.put(Row(all, 11, "m1", "Eins", labels = listOf("\\Inbox", "\\Important", "Projekte"), flagged = true))
        server.put(Row(all, 12, "m2", "Zwei", labels = listOf("\\Starred", "Projekte", "Später angelegt")))
        sync()
        suspend fun inFolder(path: String) = db.folders().ofAccount("K").single { it.path == path }.let { f -> db.mails().addressesIn(f.id).map { db.mails().byId(it.mailId)!!.subject }.toSet() }
        assertEquals(1, db.mails().byMessageId("K", "m1").size)
        assertEquals(setOf("Eins", "Zwei"), inFolder("Projekte"))
        // Es zählt der Stern der Mail, nicht das Label „Starred“.
        assertEquals(setOf("Eins"), inFolder("[Gmail]/Markiert"))
        assertEquals(setOf("Eins"), inFolder("[Gmail]/Wichtig"))
        assertEquals(setOf("Zwei"), inFolder("Später angelegt"))

        // Label weg, Labels unbekannt, Mail weg.
        server.put(Row(all, 11, "m1", "Eins", labels = listOf("\\Inbox")))
        server.put(Row(all, 12, "m2", "Zwei", labels = null))
        sync()
        assertEquals(setOf("Zwei"), inFolder("Projekte"))
        assertEquals(emptySet<String>(), inFolder("[Gmail]/Markiert"))
        server.newDatabase()
        sync()
        assertEquals(setOf("Zwei"), inFolder("Projekte"))
        server.remove(all, 12)
        sync()
        assertEquals(emptySet<String>(), inFolder("Projekte"))
    }

    @Test
    fun `Labels gelten auch, wenn Alle Nachrichten der Archivordner ist`() = runBlocking {
        fresh(AccountKind.GMAIL)
        db.accounts().upsert(listOf(db.accounts().byId("K")!!.copy(boxes = """{"archive":"Alle"}""")))
        server.folder("Alle", specialUse = "\\All")
        server.folder("Projekte", rows = "none")
        server.put(Row("Alle", 1, "m1", "Eins", labels = listOf("Projekte")))
        sync()
        assertEquals("archive", db.folders().ofAccount("K").single { it.path == "Alle" }.role)
        val folder = db.folders().ofAccount("K").single { it.path == "Projekte" }
        assertEquals(1, db.mails().addressesIn(folder.id).size)
        server.remove("Alle", 1)
        sync()
        assertEquals(0, db.mails().addressesIn(folder.id).size)
    }

    @Test
    fun `Ein Ordner, der bisher nur ein Label war, wird nachgeholt`() = runBlocking {
        fresh(AccountKind.GMAIL)
        server.folder("Alle", specialUse = "\\All")
        server.folder("Projekte", rows = "none")
        server.put(Row("Alle", 1, "m1", "Eins", labels = listOf("Projekte")))
        server.put(Row("Alle", 2, "m2", "Zwei", labels = listOf("Projekte")))
        sync()
        // Seine Zeilen stehen nicht im Protokoll. „Zwei“ gehört nicht mehr dazu.
        server.folders["Projekte"]!!.rows = "complete"
        server.mails["Projekte" to 7] = Row("Projekte", 7, "m1", "Eins")
        server.changed("Projekte")
        assertEquals(SyncOutcome.DONE, sync())
        val folder = db.folders().ofAccount("K").single { it.path == "Projekte" }
        assertEquals(listOf("7"), db.mails().addressesIn(folder.id).map { it.uid })
        assertEquals(1, db.mails().byMessageId("K", "m1").size)
    }

    private companion object {
        const val NOW = 1_000_000L
    }
}
