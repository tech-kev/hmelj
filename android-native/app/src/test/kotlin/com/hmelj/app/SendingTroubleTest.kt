package com.hmelj.app

import com.hmelj.app.FakeSending.Companion.text
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.MailNews
import com.hmelj.app.ui.compose.plannedElsewhere
import com.hmelj.app.ui.compose.reasonOf
import com.hmelj.app.ui.compose.troubleOf
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Was geschieht, wenn der Nutzer dazwischen etwas tut oder eine einzelne Mail nicht durchkommt. */
class SendingTroubleTest : SendingFixture() {
    private val broken = FakeServer.json(ServerJson.parseToJsonElement("""{"error":"Mailbox doesn't exist: Entwuerfe"}"""), 500)

    /** Tippt „Rückgängig“, während die Anfrage ans Senden noch läuft. */
    private fun undoDuringSend(id: Long) {
        sending.during = { _, path -> if (path == "/api/send") runBlocking { assertEquals(1, dao.recall(id, discard = false)) } }
    }

    // B1

    @Test
    fun `Rückgängig während der Übertragung holt sie im selben Durchgang zurück`() = runBlocking {
        sending.undoMs = 10_000
        val id = write("Halt")
        queue(id)
        undoDuringSend(id)
        sender.drain()
        assertEquals("cancelled", sending.sends.values.single().state)
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
        drafts.open += id
        settle(3)
        assertEquals(0, count("Halt"))
    }

    @Test
    fun `Geht dabei auch die Antwort verloren, fragt die App sofort nach und holt sie zurück`() = runBlocking {
        sending.undoMs = 10_000
        val id = write("Halt ohne Antwort")
        queue(id)
        undoDuringSend(id)
        sending.lose = { _, path -> path == "/api/send" }
        sender.drain()
        assertEquals("cancelled", sending.sends.values.single().state)
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
    }

    @Test
    fun `Ist hmelj danach ganz weg, wirkt Rückgängig beim nächsten Durchgang`() = runBlocking {
        sending.undoMs = 10_000
        val id = write("Halt ohne Netz")
        queue(id)
        undoDuringSend(id)
        sending.lose = { _, _ -> true }
        assertEquals(Drained.OFFLINE, sender.drain().state)
        assertEquals("Noch nicht zurück, und das steht auch so da", DraftState.RECALLING, dao.byId(id)!!.state)
        assertEquals("Ohne Wartezeit", 0L, dao.byId(id)!!.notBefore)
        sending.lose = { _, _ -> false }
        sender.drain()
        assertEquals("cancelled", sending.sends.values.single().state)
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
    }

    @Test
    fun `Lehnt der Server sie währenddessen ab, ist sie einfach wieder ein Entwurf`() = runBlocking {
        for (answer in listOf(FakeServer.json(ServerJson.parseToJsonElement("""{"error":"x"}"""), 400), broken)) {
            val id = write("Abgelehnt und zurück")
            queue(id)
            sending.refuse = answer
            undoDuringSend(id)
            sender.drain()
            assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
        }
    }

    // B2

    @Test
    fun `Ein Entwurf, der sich nicht sichern lässt, hält keine Mail auf und sagt nach einigen Versuchen warum`() = runBlocking {
        val stuck = write("Klemmt")
        assertTrue(drafts.closed(stuck))
        sending.refuseDraft = { body -> broken.takeIf { body.text("subject") == "Klemmt" } }
        val fine = write("Anderer Entwurf")
        drafts.closed(fine)
        val mail = write("Danach")
        queue(mail)
        sender.drain()
        assertEquals("accepted", sending.sends.values.single().state)
        assertEquals(listOf("Anderer Entwurf"), sending.drafts.values.map { it.body.text("subject") })
        assertTrue("Er hat seine eigene Pause", dao.byId(stuck)!!.notBefore > clock)
        assertNull("Ein Schluckauf ist noch keine Meldung", troubleOf(dao.byId(stuck)!!))

        val waits = ArrayList<Long>()
        repeat(4) {
            clock = dao.byId(stuck)!!.notBefore
            sender.drain()
            waits += dao.byId(stuck)!!.notBefore - clock
        }
        assertEquals("Die Pausen wachsen", waits.sorted().distinct(), waits)
        assertEquals("Der Server nimmt sie gerade nicht an: Mailbox doesn't exist: Entwuerfe.", troubleOf(dao.byId(stuck)!!))
        sending.refuseDraft = { null }
        settle(2)
        assertEquals(setOf("Anderer Entwurf", "Klemmt"), sending.drafts.values.mapTo(HashSet()) { it.body.text("subject") })
    }

    @Test
    fun `Reißt die Verbindung bei einem Entwurf immer ab, kommen die anderen trotzdem durch`() = runBlocking {
        val stuck = write("Zu schwer")
        drafts.closed(stuck)
        val fine = write("Leicht")
        drafts.closed(fine)
        sending.refuseDraft = { body -> FakeServer.HANG_UP.takeIf { body.text("subject") == "Zu schwer" } }
        queue(write("Mail"))
        repeat(5) { clock += 60_000; sender.drain() }
        sending.tick()
        assertEquals(1, count("Mail"))
        assertEquals(listOf("Leicht"), sending.drafts.values.map { it.body.text("subject") })
    }

    @Test
    fun `Scheitert der Server an einer Mail, gehen die anderen hinaus und der Grund steht da`() = runBlocking {
        val stuck = write("Kaputt")
        queue(stuck)
        val fine = write("Heil")
        queue(fine)
        var bad: String? = dao.byId(stuck)!!.sendKey
        sending.refuseMail = { body -> broken.takeIf { body.text("sendKey") == bad } }
        sender.drain()
        assertEquals(listOf("Heil"), sending.sends.values.map { it.subject })
        assertEquals("Vielleicht hat er sie doch, also nicht einfach öffnen", 0, dao.takeBack(stuck))
        repeat(3) { clock += 1_000_000; sender.drain() }
        assertEquals("Der Server nimmt sie gerade nicht an: Mailbox doesn't exist: Entwuerfe.", troubleOf(dao.byId(stuck)!!))
        bad = null
        settle(3)
        assertEquals(1, count("Kaputt"))
        assertNull(dao.byId(stuck))
    }

    // W2

    @Test
    fun `Woanders geplant heißt geplant und geht auch auf Wunsch nicht noch einmal hinaus`() = runBlocking {
        val id = write("Schon geplant")
        sending.decide(dao.byId(id)!!.serverDraftId, "scheduled")
        queue(id)
        sender.drain()
        val draft = dao.byId(id)!!
        assertEquals(DraftError.FATE, draft.error)
        assertTrue(reasonOf(draft), "ist schon auf einem anderen Gerät geplant" in reasonOf(draft))
        assertFalse("verworfen" in reasonOf(draft))
        assertTrue(draft.plannedElsewhere)
        assertNull("Ohne diese Angabe nimmt der Server sie nicht an", draft.resend)
        queue(id, resend = draft.resend)
        settle(3)
        assertEquals(0, sending.sends.size)
        assertNotNull("Der Text bleibt hier", dao.byId(id))
    }

    // K1, K2

    @Test
    fun `Ein offener Entwurf mit abgelaufener Wartezeit weckt den Ausgang nicht`() = runBlocking {
        val open = write("Offen")
        dao.uploadLater(open, clock + 5_000)
        queue(write("Morgen"), clock + 86_400_000)
        sender.drain()
        clock += 20_000
        sender.drain()
        val next = sender.nextIn()!!
        assertTrue("Nächster Durchgang in $next ms", next > 60_000)
    }

    @Test
    fun `Abmelden zählt auch, was gerade zurückgeholt wird`() = runBlocking {
        sending.undoMs = 60_000
        val id = write("Zurück")
        queue(id)
        sender.drain()
        assertEquals(0, dao.onlyHere())
        dao.recall(id, discard = false)
        assertEquals(1, dao.onlyHere())
    }

    // Zurückholen mit Schlüssel (S5)

    private suspend fun accepted(subject: String): Long {
        sending.undoMs = 3_600_000
        val id = write(subject)
        queue(id)
        sender.drain()
        assertEquals(1, dao.recall(id, discard = false))
        return id
    }

    @Test
    fun `Fehlt die Antwort auf das Zurückholen, gilt derselbe Schlüssel auch im nächsten Prozess`() = runBlocking {
        val id = accepted("Eigene")
        sending.lose = { method, path -> method == "DELETE" && path.startsWith("/api/scheduled/") }
        assertEquals(Drained.LATER, sender.drain().state)
        assertEquals("Der Server hat sie schon zurückgelegt", 1, sending.kept)
        assertEquals(DraftState.RECALLING, dao.byId(id)!!.state)
        val key = dao.recallOf(id)!!.key
        restart()
        sending.lose = { _, _ -> false }
        clock += 60_000
        sender.drain()
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
        assertEquals("Bestätigt, er darf sie vergessen", 0, sending.kept)
        assertTrue(dao.recalls().none { it.key == key })
        drafts.open += id
        settle(3)
        assertEquals(0, count("Eigene"))
    }

    @Test
    fun `War sie beim Zurückholen unterwegs, bleibt sie im Postausgang und sendet nie von selbst`() = runBlocking {
        val id = accepted("Unterwegs")
        sending.sends.values.single().state = "unclear"
        sender.drain()
        settle(5)
        val draft = dao.byId(id)!!
        assertEquals(DraftState.FAILED to DraftError.MAYBE_SENT, draft.state to draft.error)
        assertTrue("Vielleicht kam sie an" in reasonOf(draft))
        assertEquals(1, sending.sends.size)
    }

    @Test
    fun `Hat ein anderes Gerät die eigene Mail zurückgeholt, sagt die App das und behält den Text`() = runBlocking {
        val news = ArrayList<MailNews>()
        val listening = launch(start = CoroutineStart.UNDISPATCHED) { sender.news.collect { news += it } }
        val id = accepted("Woanders")
        // Zwischen dem Nachsehen und dem Zurückholen.
        sending.during = { _, path -> if (path == "/api/sends") sending.sends.values.single().state = "cancelled" }
        sender.drain()
        yield()
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
        assertEquals(listOf(MailNews.RECALLED_ELSEWHERE), news)
        listening.cancel()
    }

    @Test
    fun `Solange sie gerade hinausgeht, fragt die App noch einmal`() = runBlocking {
        val id = accepted("Gerade jetzt")
        val send = sending.sends.values.single()
        send.state = "sending"
        sender.drain()
        assertEquals(DraftState.RECALLING, dao.byId(id)!!.state)
        send.state = "accepted"
        clock += 10_000
        sender.drain()
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
    }

    @Test
    fun `Ein Server von früher gibt sie ohne Schlüssel zurück, und die App fragt danach nicht weiter`() = runBlocking {
        sending.old = true
        val id = accepted("Früher")
        sender.drain()
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
        assertEquals("Seine HTML-Seite auf die Bestätigung ist kein Fehler", 0, dao.recalls().size)
    }
}
