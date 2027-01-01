package com.hmelj.app

import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.actions.Receipt
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OutboxError
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.sync.AccountGate
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.OutboxSender
import com.hmelj.app.sync.SyncOutcome
import kotlin.random.Random
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Aktionen vom Antippen bis zum Server und zurück, gegen den nachgestellten Server. */
@RunWith(RobolectricTestRunner::class)
class OutboxTest {
    private companion object {
        /** Mehr Runden für eine gründliche Suche: HMELJ_ROUNDS=300. */
        val ROUNDS = System.getenv("HMELJ_ROUNDS")?.toIntOrNull() ?: 25
    }

    private val server = FakeServer()
    private val db = HmeljDatabase.inMemory(ApplicationProvider.getApplicationContext())
    private var clock = 1_800_000_000_000L
    private lateinit var client: ServerClient
    private lateinit var sync: MailSync
    private lateinit var sender: OutboxSender
    private lateinit var actions: MailActions

    @Before
    fun setUp() {
        for (path in listOf("INBOX", "Reisen", "Reisen/2027")) server.folder(path)
        server.folder("Archive", specialUse = "\\Archive")
        server.folder("Archive/Rechnungen")
        server.folder("Spam", specialUse = "\\Junk")
        server.folder("Trash", specialUse = "\\Trash")
        for (i in 1..8) server.put(FakeServer.Row("INBOX", i, "m$i", "Betreff $i", seen = i % 2 == 0))
        for (i in 1..3) server.put(FakeServer.Row("Reisen", i, "r$i", "Reise $i", date = 100L + i))
        server.web.start()
        client = ServerClient(server.web.url("/"))
        restart()
    }

    /** Ein neuer Prozess: Nur die Datenbank bleibt. */
    private fun restart() {
        val gate = AccountGate()
        sync = MailSync(db, { client }, gate)
        sender = OutboxSender(db, { client }, gate, sync::syncAccount, sync::loadRemindersHeld, now = { clock })
        actions = MailActions(db, now = { clock }, jobOf = { sender.jobs[it] })
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private suspend fun folder(path: String) = db.folders().ofAccount("K").single { it.path == path }.id
    private suspend fun mail(messageId: String) = db.mails().byMessageId("K", messageId).single().id

    /** Was der Nutzer sieht: Ordner, Kennung, gelesen, markiert. */
    private suspend fun shown(): Set<String> {
        val folders = db.folders().ofAccount("K").associateBy { it.id }
        val ids = db.mails().someOf("K", 10_000)
        val mails = db.mails().byIds(ids).associateBy { it.id }
        val overlays = db.mails().overlays(ids).associateBy { it.mailId }
        return db.mails().visiblePlaces(ids).filter { folders.getValue(it.folderId).path != "Snoozed" }.map { place ->
            val mail = mails.getValue(place.mailId)
            val overlay = overlays[mail.id]
            "${folders.getValue(place.folderId).path} ${mail.messageId} ${overlay?.seen ?: mail.seen} ${overlay?.flagged ?: mail.flagged}"
        }.toSet()
    }

    private fun onServer() = server.mails.values.filter { it.folder != "Snoozed" }.map { "${it.folder} ${it.messageId} ${it.seen} ${it.flagged}" }.toSet()

    /** Handy und Server sind sich einig, auch bei Nummern und Zahlen, und nichts ist offen. */
    private suspend fun assertSame(hint: String = "") {
        assertEquals(hint, onServer(), shown())
        for (folder in db.folders().ofAccount("K")) {
            val rows = server.mails.values.filter { it.folder == folder.path }
            assertEquals("$hint ${folder.path}", rows.map { "${it.uid}" }.toSet(), db.mails().addressesIn(folder.id).map { it.uid }.toSet())
            assertEquals("$hint Ungelesene in ${folder.path}", rows.count { !it.seen }, folder.unread)
        }
        assertEquals(hint, emptyList<String>(), db.outbox().accountsWaiting())
        assertTrue(hint, db.mails().overlays(db.mails().someOf("K", 10_000)).isEmpty())
    }

    private suspend fun settle() {
        repeat(20) {
            clock += 1_000_000
            if (sender.drain().state == Drained.EMPTY) return
        }
        error("Der Ausgang wird nicht leer: ${db.outbox().observeOpen().first()}")
    }

    private suspend fun start() = assertEquals(SyncOutcome.DONE, sync.syncAll())

    @Test
    fun `Jede Aktion wirkt sofort, kommt einmal an und springt danach nicht`() = runBlocking {
        start()
        val cases = listOf<Pair<Doing, String>>(
            Doing.ARCHIVE to "Archive", Doing.DELETE to "Trash", Doing.SPAM to "Spam", Doing.MOVE to "Reisen/2027",
        )
        for ((i, case) in cases.withIndex()) {
            val (doing, target) = case
            val id = mail("m${i + 1}")
            val done = actions.perform(doing, listOf(id), target = folder(target).takeIf { doing == Doing.MOVE })
            assertNotNull("$doing", done.receipt)
            val expected = shown()
            assertTrue("$doing", expected.any { it.startsWith("$target m${i + 1} ") } && expected.none { it.startsWith("INBOX m${i + 1} ") })
            assertEquals(Drained.EMPTY, sender.drain().state)
            assertEquals("$doing, vor dem Abgleich", expected, shown())
            assertSameExceptCounts(expected)
            sync.syncAccount("K")
            assertEquals("$doing, nach dem Abgleich", expected, shown())
            assertSame("$doing")
        }
        for (doing in listOf(Doing.READ, Doing.UNREAD, Doing.STAR, Doing.UNSTAR)) {
            val performed = actions.perform(doing, listOf(mail("m5")))
            assertNotNull("$doing", performed.receipt)
            // Ein zweites Mal gibt es nichts zu tun.
            assertNull(actions.perform(doing, listOf(mail("m5"))).receipt)
            val expected = shown()
            sender.drain()
            assertEquals("$doing", expected, shown())
            assertEquals("$doing", expected, onServer())
        }
        assertTrue(server.executed.values.all { it == 1 })
    }

    private fun assertSameExceptCounts(expected: Set<String>) = assertEquals(expected, onServer())

    @Test
    fun `Die Filter des Servers entscheiden, in welchem Archivordner sie landet`() = runBlocking {
        start()
        server.archiveFilter = "Betreff 3" to "Archive/Rechnungen"
        actions.perform(Doing.ARCHIVE, listOf(mail("m3"), mail("m4")))
        sender.drain()
        assertTrue(shown().any { it.startsWith("Archive/Rechnungen m3") } && shown().any { it.startsWith("Archive m4") })
        sync.syncAccount("K")
        assertSame()
        // Was schon in einem Unterordner des Archivs liegt, ist archiviert.
        assertNull(actions.perform(Doing.ARCHIVE, listOf(mail("m3"))).receipt)
    }

    @Test
    fun `Verschluckte Antwort und Neustart - die Aktion geschieht einmal`() = runBlocking {
        start()
        val receipt = actions.perform(Doing.ARCHIVE, listOf(mail("m1"), mail("m2"))).receipt!!
        server.fault = { FakeServer.HANG_UP }
        assertEquals(Drained.OFFLINE, sender.drain().state)
        server.fault = { null }
        // Am Server ist es geschehen, das Handy weiß es nicht und gleicht ab, bevor es wieder schickt.
        assertTrue(onServer().any { it.startsWith("Archive m1") })
        val before = shown()
        sync.syncAccount("K")
        assertEquals(before, shown())
        restart()
        assertEquals(Drained.EMPTY, sender.drain().state)
        assertEquals(before, shown())
        sync.syncAccount("K")
        assertSame()
        assertEquals(mapOf(receipt.entries.single().action.operationId to 1), server.executed)
    }

    @Test
    fun `Mitten im Senden beendet - der nächste Prozess schickt dieselbe Kennung`() = runBlocking {
        start()
        actions.perform(Doing.DELETE, listOf(mail("m1")))
        val action = db.outbox().nextReady(clock)!!
        db.outbox().begin(action.id, action.payload)
        restart()
        settle()
        sync.syncAccount("K")
        assertSame()
        assertEquals(setOf(action.operationId), server.executed.keys)
    }

    @Test
    fun `Rückgängig - nie gesendet, unterwegs und erledigt`() = runBlocking {
        start()
        val first = shown()
        val neverSent = actions.perform(Doing.ARCHIVE, listOf(mail("m1"))).receipt!!
        actions.undo(neverSent)
        assertEquals(first, shown())
        assertEquals(Drained.EMPTY, sender.drain().state)
        assertTrue("Der Server erfährt davon nichts", server.executed.isEmpty())

        for (doing in listOf(Doing.ARCHIVE, Doing.DELETE, Doing.SPAM, Doing.MOVE)) {
            val onTheWay = actions.perform(doing, listOf(mail("m1"), mail("m2")), target = folder("Reisen")).receipt!!
            server.fault = { FakeServer.HANG_UP }
            sender.drain()
            actions.undo(onTheWay)
            assertEquals("$doing unterwegs", first, shown())
            server.fault = { null }
            settle()
            assertEquals("$doing unterwegs", first, shown())
            sync.syncAccount("K")
            assertSame("$doing unterwegs")

            val done = actions.perform(doing, listOf(mail("m1"), mail("m2")), target = folder("Reisen")).receipt!!
            settle()
            if (doing == Doing.ARCHIVE) sync.syncAccount("K")
            actions.undo(done)
            assertEquals("$doing erledigt", first, shown())
            settle()
            assertEquals("$doing erledigt", first, shown())
            sync.syncAccount("K")
            assertSame("$doing erledigt")
        }
    }

    @Test
    fun `Abgelehnt wird sichtbar zurückgenommen, der Rest gilt`() = runBlocking {
        start()
        val before = shown()
        server.readOnly += "Reisen"
        actions.perform(Doing.MOVE, listOf(mail("m1")), target = folder("Reisen"))
        sender.drain()
        assertEquals(before, shown())
        val failed = db.outbox().observeOpen().first().single()
        assertEquals(OutboxState.FAILED to OutboxError.REFUSED, failed.state to failed.error)
        // Noch einmal, jetzt geht es.
        server.readOnly.clear()
        actions.again(failed.batch)
        settle()
        sync.syncAccount("K")
        assertSame()
        assertTrue(shown().any { it.startsWith("Reisen m1") })

        // Der Zielordner verschwindet, während die Aktion wartet.
        actions.perform(Doing.MOVE, listOf(mail("m2")), target = folder("Reisen/2027"))
        server.drop("Reisen/2027")
        sync.syncAccount("K")
        assertEquals(OutboxError.FOLDER_GONE, db.outbox().observeOpen().first().single().error)
        assertTrue(shown().any { it.startsWith("INBOX m2") })
        actions.cancel(db.outbox().observeOpen().first().single().batch)
        assertSame()
    }

    @Test
    fun `Später noch einmal ist kein Fehler, zu alt schon`() = runBlocking {
        start()
        actions.perform(Doing.ARCHIVE, listOf(mail("m1")))
        server.refuse = 503 to "try-again"
        assertEquals(Drained.LATER, sender.drain().state)
        assertTrue(shown().any { it.startsWith("Archive m1") })
        // Ein älterer Server kennt den Weg nicht.
        server.refuse = 404 to null
        clock += 1_000_000
        assertEquals(Drained.LATER, sender.drain().state)
        server.refuse = 410 to "action-expired"
        clock += 1_000_000
        sender.drain()
        assertEquals(OutboxError.EXPIRED, db.outbox().observeOpen().first().single().error)
        assertTrue(shown().any { it.startsWith("INBOX m1") })
    }

    @Test
    fun `Lehnt der Mailserver die Anmeldung ab, bleibt alles im Ausgang und niemand fragt vor der Zeit`() = runBlocking {
        start()
        actions.perform(Doing.ARCHIVE, listOf(mail("m1")))
        actions.perform(Doing.STAR, listOf(mail("m2")))
        val expected = shown()
        server.loginRejected["K"] = 900
        assertEquals(Drained.LATER, sender.drain().state)
        val asked = server.requests.size
        clock += 800_000
        assertEquals(Drained.LATER, sender.drain().state)
        assertEquals(asked, server.requests.size)
        assertEquals(expected, shown())
        server.loginRejected.clear()
        clock += 200_000
        assertEquals(Drained.EMPTY, sender.drain().state)
        sync.syncAccount("K")
        assertEquals(expected, shown())
        assertSame()
    }

    @Test
    fun `Am Desktop verschoben oder gelöscht, während die Aktion wartet`() = runBlocking {
        start()
        actions.perform(Doing.ARCHIVE, listOf(mail("m1"), mail("m2"), mail("m3")))
        server.moveTo("INBOX", 1, "Reisen")
        server.remove("INBOX", 2)
        server.renumber("INBOX") { it + 50 }
        settle()
        sync.syncAccount("K")
        assertSame()
        assertTrue(shown().any { it.startsWith("Archive m1") } && shown().any { it.startsWith("Archive m3") } && shown().none { " m2 " in it })
    }

    @Test
    fun `Mehrere Aktionen an einer Mail bleiben in ihrer Reihenfolge`() = runBlocking {
        start()
        val id = mail("m1")
        actions.perform(Doing.STAR, listOf(id))
        actions.perform(Doing.MOVE, listOf(id), target = folder("Reisen"))
        actions.perform(Doing.READ, listOf(id))
        actions.perform(Doing.ARCHIVE, listOf(id))
        val expected = shown()
        assertTrue("Archive m1 true true" in expected)
        settle()
        assertEquals(expected, onServer())
        assertEquals(expected, shown())
    }

    @Test
    fun `Zurückstellen, Zeit ändern, zurückholen, Wieder da abhaken`() = runBlocking {
        start()
        val wake = clock + 3_600_000
        val receipt = actions.perform(Doing.SNOOZE, listOf(mail("m1")), wakeAt = wake).receipt!!
        assertTrue(shown().none { " m1 " in it })
        settle()
        val snoozed = db.snoozed().ofAccount("K").single()
        assertEquals(wake to "INBOX", snoozed.wakeAt to snoozed.homePath)
        sync.syncAccount("K")
        assertEquals(snoozed, db.snoozed().ofAccount("K").single())
        assertSame()
        actions.resnooze(snoozed, wake + 5)
        settle()
        assertEquals(wake + 5, server.snoozed.single().wakeAt)
        assertEquals(wake + 5, db.snoozed().ofAccount("K").single().wakeAt)
        actions.wake(db.snoozed().ofAccount("K").single())
        assertTrue(shown().any { it.startsWith("INBOX m1") })
        settle()
        sync.syncAccount("K")
        assertSame()
        assertTrue(db.snoozed().ofAccount("K").isEmpty())
        assertEquals(1, receipt.count)

        server.returned["m2"] = "ab" to 1234L
        sync.syncAccount("K")
        assertEquals(1234L to "ab", db.mails().byId(mail("m2"))!!.let { it.returnedAt to it.returnedIds })
        val ticked = actions.perform(Doing.RETURNED_DONE, listOf(mail("m2"))).receipt!!
        assertEquals(0L, db.mails().overlays(listOf(mail("m2"))).single().returned)
        settle()
        assertTrue(server.returned.isEmpty())
        assertNull(db.mails().byId(mail("m2"))!!.returnedAt)
        actions.undo(ticked)
        settle()
        assertEquals(1234L, db.mails().byId(mail("m2"))!!.returnedAt)
        // Die neue Kennung kommt erst mit dem Abgleich. Abhaken geht trotzdem gleich wieder.
        actions.perform(Doing.RETURNED_DONE, listOf(mail("m2")))
        settle()
        assertTrue(server.returned.isEmpty())
        // Am Desktop abgehakt.
        server.returned["m4"] = "cd" to 99L
        sync.syncAccount("K")
        server.returned.clear()
        sync.syncAccount("K")
        assertNull(db.mails().byId(mail("m4"))!!.returnedAt)
    }

    @Test
    fun `Sehr viele Mails werden eine Serveraufgabe mit Fortschritt und Rücknahme`() = runBlocking {
        for (i in 100..700) server.put(FakeServer.Row("INBOX", i, "v$i", "Viele $i", seen = false))
        start()
        val first = shown()
        val inbox = db.mails().addressesIn(folder("INBOX")).map { it.mailId }
        val receipt = actions.perform(Doing.ARCHIVE, inbox).receipt!!
        assertEquals(609, receipt.count)
        val expected = shown()
        // Die Antwort auf das Anlegen geht verloren. Es bleibt bei einer Aufgabe.
        server.fault = { if (server.requests[it - 1].startsWith("/api/jobs?account")) FakeServer.HANG_UP else null }
        sender.drain()
        server.fault = { null }
        restart()
        clock += 1_000_000
        sender.drain()
        assertEquals(1, server.jobCount)
        assertEquals(609, ActionPayload.of(db.outbox().observeOpen().first().single().payload).total)
        assertEquals(expected, shown())
        settle()
        assertEquals(expected, shown())
        assertSame()
        actions.undo(receipt)
        assertEquals(first, shown())
        settle()
        assertEquals(first, shown())
        assertSame()
    }

    /** Ohne fremde Änderungen gilt: Was das Handy zeigt, steht danach genau so am Server. */
    @Test
    fun `Zufall - was das Handy zeigt, geschieht`() = runBlocking {
        start()
        repeat(ROUNDS) { round -> play(Random(round), strangers = false, hint = "Runde $round") }
    }

    /** Mit Änderungen von anderen Geräten, Umbrüchen und Neustarts: Am Ende sind sich beide einig, und nichts geschah zweimal. */
    @Test
    fun `Zufall - auch mit Änderungen von anderswo stimmen beide überein`() = runBlocking {
        start()
        repeat(ROUNDS) { round -> play(Random(1000 + round), strangers = true, hint = "Runde $round") }
    }

    private suspend fun play(random: Random, strangers: Boolean, hint: String) {
        var last: Receipt? = null
        var new = 0
        val trace = StringBuilder(hint)
        repeat(3) { server.put(FakeServer.Row("INBOX", server.freshUid("INBOX"), "neu$hint${new++}", "Neu", seen = false)) }
        server.changed("INBOX")
        sync.syncAccount("K")
        repeat(12) {
            when (random.nextInt(if (strangers) 14 else 10)) {
                in 0..5 -> {
                    val ids = db.mails().someOf("K", 10_000)
                    val visible = db.mails().visiblePlaces(ids).groupBy({ it.folderId }, { it.mailId })
                    val from = visible.keys.filter { id -> db.folders().ofAccount("K").none { it.id == id && it.path in listOf("Trash", "Snoozed") } }.sorted()
                    if (from.isNotEmpty()) {
                        val view = from.random(random)
                        val chosen = visible.getValue(view).shuffled(random).take(random.nextInt(1, 4))
                        val doing = listOf(Doing.ARCHIVE, Doing.DELETE, Doing.MOVE, Doing.SPAM, Doing.READ, Doing.UNREAD, Doing.STAR, Doing.UNSTAR, Doing.NOT_SPAM, Doing.SNOOZE).random(random)
                        val target = listOf("Reisen", "Reisen/2027", "INBOX").random(random)
                        last = actions.perform(doing, chosen, listOf(view), folder(target), clock + 99).receipt ?: last
                        trace.append("\n$doing $chosen $target")
                    }
                }
                6 -> last?.let { actions.undo(it); last = null; trace.append("\nzurück") }
                7 -> {
                    // Die Anfrage geht verloren, die Antwort geht verloren, oder der Server mag gerade nicht.
                    val from = server.requests.size
                    when (random.nextInt(3)) {
                        0 -> server.fault = { n -> if ((n - from) % 2 == 1) FakeServer.HANG_UP else null }
                        1 -> server.fault = { FakeServer.HANG_UP }
                        else -> server.refuse = 503 to "try-again"
                    }
                    sender.drain()
                    server.fault = { null }
                    server.refuse = null
                    trace.append("\nStörung")
                }
                8 -> {
                    clock += 1_000_000
                    val before = shown()
                    sender.drain()
                    if (!strangers) assertEquals("$trace\nspringt beim Eintragen ${db.outbox().observeOpen().first()}", before, shown())
                    if (random.nextBoolean()) restart()
                    trace.append("\nschicken")
                }
                9 -> {
                    val before = shown()
                    sync.syncAccount("K")
                    if (!strangers) assertEquals("$trace\nspringt beim Abgleich", before, shown())
                    trace.append("\nabgleichen")
                }
                10, 11 -> server.mails.values.filter { it.folder != "Snoozed" }.randomOrNull(random)?.let { row ->
                    trace.append("\nfremd ${row.folder} ${row.messageId}")
                    when (random.nextInt(4)) {
                        0 -> server.remove(row.folder, row.uid).also { server.changed(row.folder) }
                        1 -> server.put(row.copy(seen = !row.seen)).also { server.changed(row.folder) }
                        else -> server.moveTo(row.folder, row.uid, listOf("Reisen", "Archive", "INBOX", "Trash").random(random))
                    }
                }
                12 -> server.put(FakeServer.Row("INBOX", server.freshUid("INBOX"), "neu$hint${new++}", "Neu", seen = false)).also { server.changed("INBOX") }
                13 -> server.renumber("INBOX") { it + 1000 }.also { trace.append("\nneu nummeriert") }
            }
        }
        val before = shown()
        settle()
        if (!strangers) assertEquals("$trace\nam Ende", before, shown())
        for (open in db.outbox().observeOpen().first()) {
            assertTrue("$trace\n$open", strangers)
            actions.cancel(open.batch)
        }
        assertEquals("$trace", SyncOutcome.DONE, sync.syncAccount("K"))
        assertSame("$trace")
        assertTrue("$trace\nzweimal geschehen", server.executed.values.all { it == 1 })
    }
}
