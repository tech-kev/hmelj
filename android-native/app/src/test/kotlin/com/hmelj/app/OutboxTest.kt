package com.hmelj.app

import android.content.Context
import android.os.PowerManager
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.Receipt
import com.hmelj.app.data.db.OutboxError
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.mail.snoozedItems
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.push.Awake
import com.hmelj.app.push.NoticeButton
import com.hmelj.app.push.NoticePress
import com.hmelj.app.push.press
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.Outbox
import com.hmelj.app.sync.SyncOutcome
import kotlin.random.Random
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Aktionen vom Antippen bis zum Server und zurück, gegen den nachgestellten Server. */
@RunWith(RobolectricTestRunner::class)
class OutboxTest : OutboxFixture() {
    private companion object {
        /** Mehr Runden für eine gründliche Suche: HMELJ_ROUNDS=300. */
        val ROUNDS = System.getenv("HMELJ_ROUNDS")?.toIntOrNull() ?: 25
    }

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
        assertEquals(1, server.executed[action.operationId])
        assertTrue(server.executed.values.all { it == 1 })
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
    fun `Eine späte Antwort aus der alten Nummerierung verdrängt keine neue Nummer`() = runBlocking {
        start()
        // Der Server hat den Stern gesetzt, nur die Antwort fehlt. Danach zählt er neu.
        server.fault = { FakeServer.HANG_UP }
        actions.perform(Doing.STAR, listOf(mail("m1")))
        sender.drain()
        server.fault = { null }
        server.renumber("INBOX") { it + 1 }
        sync.syncAccount("K")
        settle()
        sync.syncAccount("K")
        assertSame()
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

    private suspend fun waiting(subject: String) = snoozedItems(db).first().single { it.subject == subject }

    @Test
    fun `Eine andere Zeit oder Jetzt zurückholen gilt nur dieser einen Mail`() = runBlocking {
        start()
        for (onTheWay in listOf(false, true)) {
            val ids = listOf("m1", "m2", "m3").map { mail(it) }
            actions.perform(Doing.SNOOZE, ids, wakeAt = clock + 50_000_000)
            val time = clock + 50_000_000
            if (onTheWay) {
                // Der Server hat sie schon zurückgestellt, nur die Antwort fehlt.
                server.fault = { FakeServer.HANG_UP }
                assertEquals(Drained.OFFLINE, sender.drain().state)
                server.fault = { null }
            }
            waiting("Betreff 1").let { actions.changeWaitingSnooze(it.waiting!!, it.mailId!!, time + 7) }
            waiting("Betreff 2").let { actions.wakeWaiting(it.waiting!!, it.mailId!!) }
            val expected = mapOf("Betreff 1" to time + 7, "Betreff 3" to time)
            assertEquals("$onTheWay", expected, snoozedItems(db).first().associate { it.subject to it.wakeAt })
            assertTrue(shown().any { it.startsWith("INBOX m2 ") })
            settle()
            sync.syncAccount("K")
            assertEquals("$onTheWay", expected, server.snoozed.associate { it.subject to it.wakeAt })
            assertEquals("$onTheWay", expected, snoozedItems(db).first().associate { it.subject to it.wakeAt })
            assertSame("$onTheWay")
            for (record in db.snoozed().ofAccount("K")) actions.wake(record)
            settle()
            sync.syncAccount("K")
        }
    }

    @Test
    fun `Eine Rücknahme wartet nur auf ein Zurückstellen, wenn sie selbst Zurückgestelltem gilt`() = runBlocking {
        start()
        actions.perform(Doing.SNOOZE, listOf(mail("m2")), wakeAt = clock + 90_000_000)
        settle()
        val resnoozed = actions.resnooze(db.snoozed().ofAccount("K").single(), clock + 95_000_000)
        settle()
        val starred = requireNotNull(actions.perform(Doing.STAR, listOf(mail("r1"))).receipt)
        sender.drain()
        // Das Zurückstellen kommt nicht durch.
        server.stumbles = { if (it.url.encodedPath == "/api/actions" && "\"kind\":\"snooze\"" in it.body!!.utf8()) FakeServer.json(ServerJson.parseToJsonElement("""{"error":"x","code":"try-again"}"""), 503) else null }
        actions.perform(Doing.SNOOZE, listOf(mail("m1")), wakeAt = clock + 90_000_000)
        actions.undo(starred)
        actions.undo(resnoozed)
        assertEquals(Drained.LATER, sender.drain().state)
        assertTrue(server.mails.values.none { it.flagged })
        assertEquals(listOf("snooze", "undo"), db.outbox().observeOpen().first().map { it.kind })
        server.stumbles = { null }
        settle()
        sync.syncAccount("K")
        assertSame()
    }

    @Test
    fun `Eine Rücknahme findet ihre Serveraufgabe auch in einem neuen Prozess`() = runBlocking {
        for (i in 100..700) server.put(FakeServer.Row("INBOX", i, "v$i", "Viele $i"))
        start()
        val first = shown()
        val receipt = actions.perform(Doing.ARCHIVE, db.mails().addressesIn(folder("INBOX")).map { it.mailId }).receipt!!
        // Angelegt, aber das Handy erfährt es nicht.
        server.fault = { if (server.requests[it - 1].startsWith("/api/jobs?account")) FakeServer.HANG_UP else null }
        sender.drain()
        server.fault = { null }
        actions.undo(receipt)
        // Jetzt findet es die Aufgabe wieder, und danach endet der Prozess, bevor die Rücknahme ankommt.
        server.unreachable = { it.endsWith("/undo") }
        while (db.outbox().observeOpen().first().size > 1) {
            clock += 1_000_000
            sender.drain()
        }
        restart()
        server.unreachable = { false }
        settle()
        assertEquals(first, shown())
        assertEquals(first, onServer())
        assertSame()
    }

    @Test
    fun `Ein hängendes Konto hält die Aktionen der anderen nicht auf`() = runBlocking {
        server.accounts = listOf("K", "L")
        start()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val lock = ApplicationProvider.getApplicationContext<Context>().getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "test:ausgang")
        val outbox = Outbox(db, sender, scope, Awake(lock), {}, {})
        try {
            server.hangs["K"] = 4_000
            actions.perform(Doing.STAR, listOf(mail("m1")))
            scope.launch { outbox.run() }
            outbox.queued()
            withTimeout(3_000) { while (db.outbox().observeOpen().first().single().state != OutboxState.RUNNING) delay(20) }
            delay(200)
            actions.perform(Doing.STAR, listOf(db.mails().byMessageId("L", "m2").single().id))
            val began = System.nanoTime()
            outbox.queued()
            withTimeout(5_000) { while ("L" in db.outbox().accountsWaiting()) delay(20) }
            val took = (System.nanoTime() - began) / 1_000_000
            assertTrue("$took ms", took < 2_500)
            assertEquals(listOf("K"), db.outbox().accountsWaiting())
        } finally {
            scope.cancel()
            server.hangs.clear()
            // Die hängende Anfrage läuft im Server noch zu Ende.
            delay(4_000)
        }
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

    /** Dasselbe mit Serveraufgaben schon ab zwei Mails, von denen immer wieder ein Teil scheitert, und mit winzigen Seiten beim Abgleich. */
    @Test
    fun `Zufall - auch mit Serveraufgaben, die zum Teil scheitern`() = runBlocking {
        jobFrom = 2
        pageSize = 4
        restart()
        start()
        repeat(ROUNDS) { round -> play(Random(2000 + round), strangers = true, hint = "Runde $round") }
        // Sonst prüfte der Zufall nichts.
        assertTrue("${server.purged.size} gelöscht, ${server.jobCount} Aufgaben", server.purged.size >= ROUNDS / 5 && server.jobCount > ROUNDS)
    }

    /** Betreffs, deren endgültiges Löschen bestätigt wurde. Alles andere darf kein Auftrag je verschwinden lassen. */
    private val allowed = HashSet<String>()

    /** Eine Benachrichtigung bleibt stehen, während sich die Mail längst bewegt. */
    private val notices = ArrayList<NoticePress>()

    private fun assertNothingLost(hint: String) =
        assertEquals("$hint\nendgültig gelöscht ohne Bestätigung", emptyList<String>(), server.purged.map { it.subject }.filter { it !in allowed })

    private suspend fun play(random: Random, strangers: Boolean, hint: String) {
        var last: Receipt? = null
        var new = 0
        val trace = StringBuilder(hint)
        // Jede dritte ohne Message-ID. Dann schützt nur die richtige Nummer.
        fun arrive(folder: String = "INBOX") = server.freshUid(folder).let { uid ->
            val name = "$hint ${new++}"
            server.put(FakeServer.Row(folder, uid, "neu$name".takeIf { !strangers || new % 3 != 0 }, name, seen = false, size = 200 + random.nextInt(100_000)))
            server.changed(folder)
        }
        repeat(3) { arrive() }
        if (strangers) repeat(2) { arrive("Trash") }
        sync.syncAccount("K")
        suspend fun anything() = db.mails().someOf("K", 1_000_000).let { ids -> ids.chunked(10_000).flatMap { db.mails().visiblePlaces(it) }.groupBy({ it.folderId }, { it.mailId }) }
        suspend fun path(id: Long) = db.folders().ofAccount("K").firstOrNull { it.id == id }?.path
        db.mails().addressesIn(folder("INBOX")).shuffled(random).take(2).forEach { place ->
            val mail = db.mails().byId(place.mailId)!!
            notices += NoticePress(NoticeButton.entries.random(random), "t", mail.id, "K", "INBOX", place.uid!!, mail.messageId, mail.subject, false)
        }
        // Eine Rückfrage, die eine Weile offen steht.
        var question: Map<Long, Set<Long>>? = null
        repeat(14) {
            when (random.nextInt(if (strangers) 20 else 13)) {
                in 0..5 -> {
                    val visible = anything()
                    val from = visible.keys.filter { path(it) !in listOf("Trash", "Snoozed") }.sorted()
                    if (from.isNotEmpty()) {
                        val view = from.random(random)
                        val chosen = visible.getValue(view).shuffled(random).take(random.nextInt(1, 4))
                        val doing = listOf(Doing.ARCHIVE, Doing.DELETE, Doing.DELETE, Doing.MOVE, Doing.SPAM, Doing.READ, Doing.UNREAD, Doing.STAR, Doing.UNSTAR, Doing.NOT_SPAM, Doing.SNOOZE).random(random)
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
                10 -> {
                    val visible = anything()
                    val from = visible.keys.filter { path(it) != "Snoozed" }.sortedByDescending { id -> visible.getValue(id).size }.take(3)
                    val some = (visible.entries.filter { path(it.key) == "Trash" }.flatMap { it.value }.shuffled(random).take(2) + from.flatMap { visible.getValue(it) }.shuffled(random).take(1)).distinct()
                    question = actions.permanent(some)
                    trace.append("\nFrage ${question.keys}")
                }
                11 -> question?.let { confirmed ->
                    val done = actions.perform(Doing.DELETE_FOR_GOOD, confirmed.keys, confirmed = confirmed).receipt
                    done?.mailIds?.let { ids -> allowed += db.mails().byIds(ids).map { it.subject } }
                    question = null
                    trace.append("\nendgültig ${done?.mailIds}")
                }
                12 -> notices.randomOrNull(random)?.let { notice ->
                    notices -= notice
                    actions.press(db, notice)
                    trace.append("\nBenachrichtigung ${notice.button} ${notice.mailId}")
                }
                13, 14 -> server.mails.values.filter { it.folder != "Snoozed" }.randomOrNull(random)?.let { row ->
                    trace.append("\nfremd ${row.folder} ${row.subject}")
                    when (random.nextInt(5)) {
                        0 -> server.remove(row.folder, row.uid).also { server.changed(row.folder) }
                        1 -> server.put(row.copy(seen = !row.seen)).also { server.changed(row.folder) }
                        else -> server.moveTo(row.folder, row.uid, listOf("Reisen", "Archive", "INBOX", "Trash", "Trash").random(random))
                    }
                }
                15 -> arrive()
                16 -> {
                    // Viele neue Nummern gehörten eben noch einer anderen Mail.
                    val folder = listOf("INBOX", "Trash").random(random)
                    server.renumber(folder) { it + 1 }
                    trace.append("\nneu nummeriert $folder")
                    if (random.nextBoolean()) {
                        val from = server.requests.size
                        val pages = random.nextInt(1, 4)
                        server.fault = { n -> if (n > from + pages) FakeServer.HANG_UP else null }
                        sync.syncAccount("K")
                        server.fault = { null }
                        trace.append(", halb abgeglichen")
                    }
                }
                17 -> {
                    db.outbox().observeOpen().first().filter { it.state == OutboxState.FAILED }.randomOrNull(random)?.let { actions.again(it.batch); trace.append("\nnoch einmal") }
                }
                18 -> {
                    val some = random.nextInt(4)
                    server.jobFails = { it.uid % 4 == some }
                    if (random.nextInt(3) == 0) server.readOnly += listOf("Trash", "Reisen", "Archive").random(random) else server.readOnly.clear()
                    trace.append("\nscheitert $some ${server.readOnly}")
                }
                // Jemand ändert im Web, was Löschen bedeutet. Das Handy weiß davon nichts.
                19 -> server.deleteBehavior = listOf("trash", "expunge").random(random).also { trace.append("\n$it") }
            }
            assertNothingLost("$trace")
        }
        server.jobFails = { false }
        server.readOnly.clear()
        val before = shown()
        settle()
        if (!strangers) assertEquals("$trace\nam Ende", before, shown())
        assertNothingLost("$trace")
        for (open in db.outbox().observeOpen().first()) {
            assertTrue("$trace\n$open", strangers)
            actions.cancel(open.batch)
        }
        server.deleteBehavior = "trash"
        assertEquals("$trace", SyncOutcome.DONE, sync.syncAccount("K"))
        assertSame("$trace")
        assertTrue("$trace\nzweimal geschehen", server.executed.values.all { it == 1 })
    }
}
