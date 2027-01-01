package com.hmelj.app

import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.db.RecallStage
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.Recalled
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Eine am Desktop geplante Mail aufs Handy holen. Ihren Inhalt kennt bis dahin nur der Server. */
class RecallTest : SendingFixture() {
    private val body = ServerJson.parseToJsonElement(
        """{"identityId":"i","to":"kim@post.example","subject":"Vom Desktop","html":"<div>Hallo Kim</div>","text":"Hallo Kim",
           "attachments":[{"filename":"Liste.txt","contentType":"text/plain","contentBase64":"SW5oYWx0"}]}""",
    ).jsonObject

    /** Wie `Outgoing.editScheduled`: erst die Vorschau, dann die Zeile, dann fragen. */
    private suspend fun wish(): RecallEntity {
        sending.plannedElsewhere(body, clock + 86_400_000)
        val row = RecallEntity(
            UUID.randomUUID().toString(), sending.sends.values.single().id, open = true, subject = "Vom Desktop", createdAt = clock,
            preview = JsonObject(body + ("attachments" to ServerJson.parseToJsonElement("""[{"filename":"Liste.txt"}]"""))).toString(),
        )
        dao.putRecall(row)
        return row
    }

    private suspend fun assertHere() {
        val draft = dao.all().single()
        assertEquals("Vom Desktop" to "<div>Hallo Kim</div>", draft.subject to draft.bodyHtml)
        assertEquals("Inhalt", File(dao.attachments(draft.id).single().storedPath!!).readText())
        assertEquals(DraftState.EDITING, draft.state)
        settle(3)
        assertEquals(0, count("Vom Desktop"))
    }

    @Test
    fun `Kommt die Antwort nicht an, holt auch der nächste Prozess Text und Anhang`() = runBlocking {
        val row = wish()
        sending.lose = { method, _ -> method == "DELETE" }
        assertEquals(Drained.OFFLINE, sender.drain().state)
        assertEquals("Ab hier hat sie nur noch der Server", 1, sending.kept)
        assertTrue(dao.all().isEmpty())
        assertEquals("Davor warnt das Abmelden", 1, dao.onlyHere())
        restart()
        sending.lose = { _, _ -> false }
        val done = ArrayList<Recalled>()
        val listening = launch(start = CoroutineStart.UNDISPATCHED) { sender.recalls.done.collect { done += it } }
        sender.drain()
        yield()
        assertEquals(listOf(row.key to false), done.map { it.key to it.withoutFiles })
        listening.cancel()
        assertEquals(0, sending.kept)
        assertEquals(0, dao.recalls().size)
        assertHere()
    }

    @Test
    fun `Bestätigt wird erst, wenn Text und Anhang auf dem Handy liegen`() = runBlocking {
        wish()
        var savedBefore: Boolean? = null
        sending.during = { _, path -> if (path.endsWith("/recalled")) savedBefore = runBlocking { dao.all().singleOrNull()?.let { dao.attachments(it.id) }?.single()?.storedPath?.let { File(it).exists() } } }
        sending.lose = { _, path -> path.endsWith("/recalled") }
        sender.drain()
        assertEquals(true, savedBefore)
        // Geht nur die Bestätigung verloren, entsteht kein zweiter Entwurf.
        assertEquals(RecallStage.KEPT, dao.recalls().single().stage)
        restart()
        sending.lose = { _, _ -> false }
        clock += 60_000
        sender.drain()
        assertEquals(0, dao.recalls().size)
        assertHere()
    }

    @Test
    fun `War sie gerade unterwegs, liegt sie im Postausgang und nicht offen da`() = runBlocking {
        wish()
        sending.sends.values.single().state = "unclear"
        sender.drain()
        val draft = dao.all().single()
        assertEquals(DraftState.FAILED to DraftError.MAYBE_SENT, draft.state to draft.error)
        settle(4)
        assertEquals("Nie von selbst noch einmal", 1, sending.sends.size)
    }

    @Test
    fun `Schon gesendet oder woanders zurückgeholt, dann gibt es hier keinen Entwurf`() = runBlocking {
        val row = wish()
        sending.sends.values.single().state = "sent"
        val done = ArrayList<Recalled>()
        val listening = launch(start = CoroutineStart.UNDISPATCHED) { sender.recalls.done.collect { done += it } }
        sender.drain()
        yield()
        listening.cancel()
        assertEquals("Wer darauf wartet, erfährt das Ende", listOf(Recalled(row.key, null, open = true)), done)
        assertEquals("Bis es der Nutzer gelesen hat", RecallStage.GONE, dao.recalls().single().stage)
        assertTrue(dao.all().isEmpty())
        assertEquals("Danach wartet niemand mehr darauf", Drained.EMPTY, sender.drain().state)
    }

    @Test
    fun `Geht sie gerade hinaus, wird nur später noch einmal gefragt`() = runBlocking {
        wish()
        val send = sending.sends.values.single()
        send.state = "sending"
        sender.drain()
        assertEquals(RecallStage.ASKED, dao.recalls().single().stage)
        send.state = "accepted"
        clock += 60_000
        sender.drain()
        assertHere()
    }

    @Test
    fun `Ein Server von früher gibt sie einmal her, danach bleibt der Text aus der Vorschau`() = runBlocking {
        sending.old = true
        wish()
        sending.lose = { method, _ -> method == "DELETE" }
        sender.drain()
        sending.lose = { _, _ -> false }
        val done = ArrayList<Recalled>()
        val listening = launch(start = CoroutineStart.UNDISPATCHED) { sender.recalls.done.collect { done += it } }
        sender.drain()
        yield()
        listening.cancel()
        assertTrue("Die Anhänge sind verloren, und das sagt die App", done.single().withoutFiles)
        assertEquals("<div>Hallo Kim</div>", dao.all().single().bodyHtml)
        assertFalse(dao.all().single().state == DraftState.FAILED)
        assertEquals(0, dao.recalls().size)
    }
}
