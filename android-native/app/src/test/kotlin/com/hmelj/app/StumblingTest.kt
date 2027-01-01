package com.hmelj.app

import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.outboxEntries
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.sync.Drained
import java.util.Collections
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Scheitert der Server nur an einer Aktion, geht alles andere weiter. */
@RunWith(RobolectricTestRunner::class)
class StumblingTest : OutboxFixture() {
    private val odd = mapOf(
        "500 ohne code" to MockResponse(code = 500, body = """{"error":"x"}"""),
        "403 als Seite" to MockResponse(code = 403, body = "<html>"),
        "200 als Seite" to MockResponse(code = 200, body = "<html>"),
        "504 nur hier" to MockResponse(code = 504, body = "<html>"),
        "abgebrochen" to FakeServer.HANG_UP,
    )

    private fun about(request: RecordedRequest, messageId: String) =
        request.url.encodedPath == "/api/actions" && "\"messageId\":\"$messageId\"" in request.body!!.utf8()

    private suspend fun payloads() = db.outbox().observeOpen().first().map { ActionPayload.of(it.payload) }
    private fun at(messageId: String) = server.mails.values.single { it.messageId == messageId }

    @Test
    fun `Eine Aktion ohne brauchbare Antwort hält die anderen nicht auf`() = runBlocking {
        start()
        for ((name, answer) in odd) {
            val told = Collections.synchronizedList(ArrayList<ServerResult<*>>())
            client = ServerClient(server.web.url("/"), onResult = { told += it })
            val folder = if (at("m1").folder == "INBOX") "Reisen" else "INBOX"
            val flagged = at("m2").flagged
            server.stumbles = { if (about(it, "m1")) answer else null }
            actions.perform(Doing.MOVE, listOf(mail("m1")), target = folder(folder))
            // Dieselbe Mail: erst nach dem Verschieben.
            actions.perform(if (at("m1").flagged) Doing.UNSTAR else Doing.STAR, listOf(mail("m1")))
            actions.perform(if (flagged) Doing.UNSTAR else Doing.STAR, listOf(mail("m2")))
            val before = at("m1")
            assertEquals(name, Drained.LATER, sender.drain("K").state)
            assertEquals(name, !flagged, at("m2").flagged)
            assertEquals(name, before, at("m1"))
            // Der Server ist da, also steht auch nirgends „offline“.
            assertFalse(name, ServerResult.Offline in told)

            // Sie wartet immer länger, und erst nach ein paar Versuchen steht da, warum.
            val pauses = ArrayList<Long>()
            repeat(3) { round ->
                assertEquals(name, round >= 2, outboxEntries(db).first().first().stuck)
                pauses += requireNotNull(db.outbox().nextDue(clock, "K")) - clock
                val asked = server.requests.size
                sender.drain("K")
                assertEquals("$name: nicht vor der Zeit", asked, server.requests.size)
                clock += pauses.last()
                sender.drain("K")
            }
            assertEquals(name, pauses.sorted().distinct(), pauses)
            assertEquals(name, before, at("m1"))
            assertEquals(name, 2, outboxEntries(db).first().size)

            server.stumbles = { null }
            settle()
            assertEquals(name, folder to !before.flagged, at("m1").let { it.folder to it.flagged })
            sync.syncAccount("K")
            assertSame(name)
        }
    }

    @Test
    fun `Abbrechen wirkt sofort, ob der Server sie ausgeführt hat oder nicht`() = runBlocking {
        start()
        for (executed in listOf(false, true)) {
            val answer = odd.getValue("500 ohne code")
            if (executed) server.fault = { n -> answer.takeIf { server.requests[n - 1].startsWith("/api/actions") } } else server.stumbles = { if (about(it, "m1")) answer else null }
            actions.perform(Doing.ARCHIVE, listOf(mail("m1")))
            sender.drain("K")
            server.fault = { null }
            assertEquals(if (executed) "Archive" else "INBOX", at("m1").folder)
            actions.cancel(outboxEntries(db).first().single().batch)
            // Ohne dass die Uhr weitergeht.
            assertEquals(Drained.EMPTY, sender.drain("K").state)
            assertEquals("INBOX", at("m1").folder)
            sync.syncAccount("K")
            assertSame("ausgeführt: $executed")
            server.stumbles = { null }
        }
    }

    @Test
    fun `Startet der Server neu, ist das offline und kein Fehler der Aktion`() = runBlocking {
        start()
        for (code in listOf(502, 503, 504)) {
            server.stumbles = { MockResponse(code = code, body = "<html>") }
            actions.perform(if (at("m1").flagged) Doing.UNSTAR else Doing.STAR, listOf(mail("m1")))
            repeat(5) { assertEquals(Drained.OFFLINE, sender.drain("K").state) }
            assertEquals(listOf(0), payloads().map { it.stumbles })
            assertFalse(outboxEntries(db).first().single().stuck)
            server.stumbles = { null }
            // Sobald er da ist, geht sie ohne Wartezeit hinaus.
            assertEquals(Drained.EMPTY, sender.drain("K").state)
        }
        sync.syncAccount("K")
        assertSame()
    }

    @Test
    fun `Fehlen nach einer neuen Nummerierung die Nummern, warten nur die Aktionen in diesem Ordner`() = runBlocking {
        pageSize = 2
        restart()
        start()
        server.renumber("INBOX") { it + 20 }
        // Der Abgleich bricht nach der Rücksetzung ab, und danach jedes Mal wieder.
        val from = server.requests.size
        server.fault = { n -> if (n > from + 1) FakeServer.HANG_UP else null }
        sync.syncAccount("K")
        server.fault = { null }
        server.stumbles = { if (it.url.encodedPath == "/api/changes") odd.getValue("500 ohne code") else null }
        actions.perform(Doing.STAR, listOf(mail("m1")))
        actions.perform(Doing.STAR, listOf(mail("r1")))
        assertEquals(Drained.LATER, sender.drain("K").state)
        assertTrue(at("r1").flagged)
        assertFalse(at("m1").flagged)
        server.stumbles = { null }
        settle()
        assertTrue(at("m1").flagged)
        sync.syncAccount("K")
        assertSame()
    }

    @Test
    fun `Auch eine Serveraufgabe hält nichts auf und lässt sich abbrechen`() = runBlocking {
        jobFrom = 3
        restart()
        start()
        for (created in listOf(false, true)) {
            val jobs = server.jobCount
            fun creates(path: String, method: String) = path.startsWith("/api/jobs?account") || (path == "/api/jobs" && method == "POST")
            val answer = odd.getValue("500 ohne code")
            if (created) server.fault = { n -> answer.takeIf { creates(server.requests[n - 1], "") } } else server.stumbles = { if (creates(it.url.encodedPath, it.method)) answer else null }
            actions.perform(Doing.ARCHIVE, (1..4).map { mail("m$it") })
            actions.perform(if (created) Doing.UNSTAR else Doing.STAR, listOf(mail("r1")))
            assertEquals(Drained.LATER, sender.drain("K").state)
            assertEquals(!created, at("r1").flagged)
            assertEquals(jobs + if (created) 1 else 0, server.jobCount)
            server.fault = { null }
            actions.cancel(outboxEntries(db).first().single().batch)
            settle()
            assertEquals(setOf("INBOX"), (1..4).map { at("m$it").folder }.toSet())
            assertEquals("Nichts wird noch angelegt", if (created) jobs + 2 else jobs, server.jobCount)
            sync.syncAccount("K")
            assertSame("angelegt: $created")
            server.stumbles = { null }
        }
    }
}
