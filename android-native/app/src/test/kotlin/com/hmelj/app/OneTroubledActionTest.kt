package com.hmelj.app

import androidx.room.useWriterConnection
import com.hmelj.app.data.actions.ActionKind
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.outboxEntries
import com.hmelj.app.data.db.OutboxError
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.mail.snoozedItems
import com.hmelj.app.sync.AccountGate
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.OutboxSender
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Geht auf dem Handy bei einer Aktion etwas schief, gehört das nur zu ihr. */
@RunWith(RobolectricTestRunner::class)
class OneTroubledActionTest : OutboxFixture() {
    private suspend fun sql(text: String) = db.useWriterConnection { it.usePrepared(text) { row -> row.step() } }
    private fun at(messageId: String) = server.mails.values.single { it.messageId == messageId }
    private suspend fun entries() = outboxEntries(db).first()
    private suspend fun open() = db.outbox().observeOpen().first()

    @Test
    fun `Ein beschädigter Inhalt geht nie hinaus, steht mit Grund da und hält nichts auf`() = runBlocking {
        start()
        for (broken in listOf("", "{", "null", "[]", """{"add":5}""", """{"records":"x","of":1""")) for (begun in listOf(false, true)) {
            val before = at("m1")
            val flagged = at("m2").flagged
            actions.perform(Doing.ARCHIVE, listOf(mail("m1")))
            val id = open().single().id
            sql("UPDATE outbox SET payload = '$broken'" + if (begun) ", state = 'running', attempts = 1" else "")
            // Dieselbe Mail noch einmal, und eine andere.
            actions.perform(if (before.flagged) Doing.UNSTAR else Doing.STAR, listOf(mail("m1")))
            actions.perform(if (flagged) Doing.UNSTAR else Doing.STAR, listOf(mail("m2")))
            // Ein neuer Prozess, und die Seiten, die den Inhalt zeigen.
            restart()
            entries()
            snoozedItems(db).first()
            assertEquals(broken, Drained.EMPTY, sender.drain().state)
            assertEquals(broken, before.copy(flagged = !before.flagged), at("m1").copy(seen = before.seen))
            assertEquals(broken, !flagged, at("m2").flagged)
            assertEquals(OutboxState.FAILED to OutboxError.UNREADABLE, db.outbox().byId(id)!!.let { it.state to it.error })
            val entry = entries().single()
            assertTrue(entry.failed)
            // Auch „Noch einmal“ schickt nichts Erfundenes.
            actions.again(entry.batch)
            sender.drain()
            assertEquals(broken, before.folder, at("m1").folder)
            actions.acknowledge(entries().single().batch)
            assertEquals(emptyList<Any>(), entries())
            sync.syncAccount("K")
            assertSame(broken)
        }
    }

    @Test
    fun `Scheitert das Handy an einer Aktion, laufen die anderen weiter, und nach drei Versuchen steht da warum`() = runBlocking {
        start()
        for ((message, error) in listOf("constraint failed" to OutboxError.PHONE, "database or disk is full" to OutboxError.PHONE_FULL)) {
            val flagged = at("m2").flagged
            val home = at("m1").folder
            val target = if (home == "INBOX") "Reisen" else "INBOX"
            actions.perform(Doing.MOVE, listOf(mail("m1")), target = folder(target))
            val id = open().single().id
            // Der Server hat sie ausgeführt, das Handy kann das Ergebnis nicht festhalten.
            sql("CREATE TRIGGER stoerung BEFORE DELETE ON outbox WHEN OLD.id = $id BEGIN SELECT RAISE(ABORT, '$message'); END")
            actions.perform(if (flagged) Doing.UNSTAR else Doing.STAR, listOf(mail("m2")))
            val pauses = ArrayList<Long>()
            repeat(3) { round ->
                assertEquals(Drained.LATER, sender.drain().state)
                assertEquals(!flagged, at("m2").flagged)
                assertEquals(error.takeIf { it == OutboxError.PHONE_FULL || round == 2 }, entries().single().error)
                pauses += db.outbox().nextDue(clock, "K")!! - clock
                val asked = server.requests.size
                sender.drain()
                assertEquals("Nicht vor der Zeit", asked, server.requests.size)
                clock += pauses.last()
            }
            assertEquals(pauses.sorted().distinct(), pauses)
            sql("DROP TRIGGER stoerung")
            restart()
            assertEquals(Drained.EMPTY, sender.drain().state)
            assertEquals(target, at("m1").folder)
            sync.syncAccount("K")
            assertSame(message)
        }
    }

    @Test
    fun `Sie lässt sich abbrechen, und der Server nimmt Ausgeführtes zurück`() = runBlocking {
        start()
        actions.perform(Doing.ARCHIVE, listOf(mail("m1")))
        sql("CREATE TRIGGER stoerung BEFORE UPDATE ON mail WHEN OLD.id = ${mail("m1")} BEGIN SELECT RAISE(ABORT, 'x'); END")
        sql("CREATE TRIGGER stoerung2 BEFORE DELETE ON mail_address WHEN OLD.mailId = ${mail("m1")} BEGIN SELECT RAISE(ABORT, 'x'); END")
        assertEquals(Drained.LATER, sender.drain().state)
        assertEquals("Archive", at("m1").folder)
        sql("DROP TRIGGER stoerung")
        sql("DROP TRIGGER stoerung2")
        actions.cancel(entries().single().batch)
        assertEquals(Drained.EMPTY, sender.drain().state)
        assertEquals("INBOX", at("m1").folder)
        sync.syncAccount("K")
        assertSame()
    }

    @Test
    fun `Lässt sich nicht einmal die Pause festhalten, endet der Durchgang statt zu kreisen`() = runBlocking {
        start()
        actions.perform(Doing.STAR, listOf(mail("m1")))
        sql("CREATE TRIGGER stoerung BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END")
        assertEquals(Drained.OFFLINE, sender.drain().state)
        sql("DROP TRIGGER stoerung")
        assertEquals(Drained.EMPTY, sender.drain().state)
        assertTrue(at("m1").flagged)
    }

    @Test
    fun `Gelingt nach einer fertigen Serveraufgabe der Abgleich nicht, wachsen die Pausen`() = runBlocking {
        jobFrom = 3
        restart()
        start()
        actions.perform(Doing.ARCHIVE, (1..4).map { mail("m$it") })
        server.stumbles = { if (it.url.encodedPath == "/api/changes") MockResponse(code = 500, body = """{"error":"x"}""") else null }
        val pauses = ArrayList<Long>()
        repeat(12) {
            assertEquals(Drained.LATER, sender.drain().state)
            pauses += db.outbox().nextDue(clock, "K")!! - clock
            clock += pauses.last()
        }
        assertEquals(pauses.sorted(), pauses)
        assertEquals("Zuletzt jede Viertelstunde", 900_000, pauses.last())
        assertTrue(entries().single().stuck)
        server.stumbles = { null }
        settle()
        assertEquals(setOf("Archive"), (1..4).map { at("m$it").folder }.toSet())
        assertSame()
    }

    @Test
    fun `Auch kein Datenbankfehler beendet die App, aber ein Abbruch bleibt einer`() = runBlocking {
        start()
        actions.perform(Doing.SNOOZE, listOf(mail("m1")), wakeAt = clock + 90_000_000)
        settle()
        sync.syncAccount("K")
        var thrown: Throwable = IllegalStateException("x")
        val item = snoozedItems(db).first().single()
        // Ohne gespeicherten Eintrag fragt der Ausgang danach.
        sender = OutboxSender(db, { client }, AccountGate(), { throw thrown }, { throw thrown }, now = { clock })
        actions.wake(item.record!!)
        actions.perform(Doing.STAR, listOf(mail("m2")))
        sql("UPDATE outbox SET payload = '{}' WHERE kind = '${ActionKind.WAKE}'")
        sql("DELETE FROM snoozed")
        for (next in listOf(thrown, StackOverflowError(), OutOfMemoryError())) {
            thrown = next
            assertEquals(Drained.LATER, sender.drain().state)
            assertTrue(at("m2").flagged)
            clock += 1_000_000
        }
        thrown = CancellationException("zu")
        try {
            sender.drain()
            fail("Ein Abbruch darf nicht als Fehler der Aktion gelten")
        } catch (_: CancellationException) {
        }
        assertFalse(open().isEmpty())
        assertNull(open().single().error.takeIf { it == OutboxError.UNREADABLE })
    }
}
