package com.hmelj.app

import androidx.room.useWriterConnection
import com.hmelj.app.FakeSending.Companion.text
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.db.RecallStage
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.Trouble
import com.hmelj.app.ui.compose.reasonOf
import com.hmelj.app.ui.compose.troubleOf
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlin.random.Random
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import mockwebserver3.SocketEffect
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Was bei einer einzelnen Mail auch schiefgeht, alle anderen kommen im selben Durchgang an ihr Ziel. */
class OneTroubledMailTest : SendingFixture() {
    /** [id] ist der Entwurf auf dem Handy, [done] sagt, ob sie ist, wo sie hinsoll. */
    private inner class Mail(val name: String, val id: Long?, val recall: RecallEntity? = null, val mayBeDelivered: Int = 0, val done: suspend () -> Boolean) {
        /** Woran eine Anfrage zu erkennen ist, in der es um diese Mail geht. */
        suspend fun marks(): List<String> {
            val draft = id?.let { dao.byId(it) }
            val send = sending.sends.values.firstOrNull { it.subject == name }
            return listOfNotNull(name, draft?.sendKey, draft?.serverDraftId, send?.id, recall?.key, draft?.serverUid?.let { "\"uid\":$it," }, draft?.serverUid?.let { "\"uids\":[$it]" })
        }
    }

    private fun text(request: RecordedRequest) = request.url.encodedPath + "?" + request.url.encodedQuery.orEmpty() + " " + request.body?.utf8().orEmpty()

    private suspend fun attach(id: Long, name: String): String {
        val taken = (files.store("Inhalt".byteInputStream(), name, "text/plain") as DraftFiles.Outcome.Done).file
        dao.addAttachment(DraftAttachmentEntity(id, 0, taken.name, taken.mimeType, taken.size, storedPath = taken.path), clock)
        return taken.path
    }

    private fun isQueued(name: String) = sending.sends.values.any { it.subject == name && it.state == "accepted" }
    private fun saved(name: String, text: String) = sending.drafts.values.any { it.body.text("subject") == name && text in it.body.text("html") }

    /** Von allem, was ein Durchgang kennt, mindestens eine. */
    private suspend fun everyKind(): List<Mail> {
        sending.undoMs = 10_000
        val shaky = write("Unklar").also { queue(it) }
        sender.drain()
        sending.outcome = { if (it.subject == "Unklar") "unclear" else "sent" }
        clock += 20_000
        sending.tick()
        sending.delivered.clear()
        sender.drain()
        assertEquals(DraftState.UNCLEAR, dao.byId(shaky)!!.state)
        sending.outcome = { "sent" }
        // Gleich verschickt, das Handy weiß es dann noch nicht.
        val sent = write("Verschickt").also { queue(it) }
        val sentToo = write("Auch verschickt").also { queue(it) }
        val back = write("Zurück").also { queue(it, clock + 86_400_000) }
        val changed = write("Geändert").also { drafts.closed(it) }
        val thrown = write("Verworfen").also { drafts.closed(it) }
        sender.drain()
        // Gesichert, aber die Antwort kam nicht an. Danach will der Nutzer senden.
        sending.lose = { _, path -> path == "/api/drafts" }
        val lost = write("Antwort verloren").also { drafts.closed(it) }
        sender.drain()
        sending.lose = { _, _ -> false }
        assertTrue(dao.byId(lost)!!.uploadMark != null)
        clock += 15_000
        sending.tick()
        queue(lost)
        assertEquals(1, dao.recall(back, discard = false))
        assertEquals(1, dao.repeat(shaky))
        change(changed, "Neu")
        assertEquals(1, dao.discard(thrown, clock, UUID.randomUUID().toString()))
        val thrownUid = dao.byId(thrown)!!.serverUid!!.toInt()
        val first = write("Erste").also { attach(it, "erste.txt"); queue(it) }
        val last = write("Letzte").also { attach(it, "letzte.txt"); queue(it) }
        val fresh = write("Neuer Entwurf").also { drafts.closed(it) }
        sending.plannedElsewhere(ServerJson.parseToJsonElement("""{"to":"kim@post.example","subject":"Vom Desktop","html":"<div>Hallo</div>"}""").jsonObject, clock + 86_400_000)
        val recall = RecallEntity(UUID.randomUUID().toString(), sending.sends.values.single { it.subject == "Vom Desktop" }.id, preview = """{"subject":"Vom Desktop"}""", subject = "Vom Desktop", createdAt = clock)
        dao.putRecall(recall)
        dao.retryNow()
        sending.undoMs = 3_600_000
        return listOf(
            Mail("Verschickt", sent, mayBeDelivered = 1) { dao.byId(sent) == null },
            Mail("Auch verschickt", sentToo, mayBeDelivered = 1) { dao.byId(sentToo) == null },
            Mail("Unklar", shaky, mayBeDelivered = 1) { isQueued("Unklar") || count("Unklar") == 1 },
            Mail("Zurück", back) { dao.byId(back)?.state == DraftState.EDITING },
            Mail("Geändert", changed) { saved("Geändert", "Neu") },
            Mail("Verworfen", thrown) { dao.byId(thrown) == null && thrownUid !in sending.drafts },
            Mail("Antwort verloren", lost, mayBeDelivered = 1) { isQueued("Antwort verloren") },
            Mail("Erste", first, mayBeDelivered = 1) { isQueued("Erste") },
            Mail("Letzte", last, mayBeDelivered = 1) { isQueued("Letzte") },
            Mail("Neuer Entwurf", fresh) { saved("Neuer Entwurf", "Hallo") },
            Mail("Vom Desktop", null, recall) { dao.all().any { it.subject == "Vom Desktop" } && dao.recalls().none { it.key == recall.key } },
        )
    }

    private val answers: List<Pair<String, MockResponse>> = listOf(
        "Verbindung weg" to FakeServer.HANG_UP,
        "Antwort weg" to MockResponse.Builder().onResponseStart(SocketEffect.ShutdownConnection).build(),
        "Antwort halb" to MockResponse.Builder().addHeader("Content-Type", "application/json").body("{\"ok\":true,\"payload\":{" + " ".repeat(20_000) + "}}").onResponseBody(SocketEffect.ShutdownConnection).build(),
        "500 mit Grund" to json("""{"error":"kaputt"}""", 500),
        "500 ohne alles" to json("{}", 500),
        "502 HTML" to html(502), "404 HTML" to html(404), "200 HTML" to html(200),
        "429" to json("""{"error":"langsam"}""", 429), "409" to json("""{"error":"x"}""", 409), "400" to json("""{"error":"x"}""", 400), "403" to json("""{"error":"x"}""", 403),
        "leeres JSON" to json("{}", 200), "andere Form" to json("[]", 200),
        "falsche Typen" to json("""{"sends":[{"sendKey":5}],"send":{"state":[]},"uid":{},"messages":{},"payload":7,"mails":"x","gone":3}""", 200),
        "Weiterleitung" to MockResponse.Builder().code(302).addHeader("Location", "https://post.example/login").build(),
    )

    private fun json(text: String, status: Int) = MockResponse.Builder().code(status).addHeader("Content-Type", "application/json").body(text).build()
    private fun html(status: Int) = MockResponse.Builder().code(status).addHeader("Content-Type", "text/html").body("<!DOCTYPE html><p>Nein</p>").build()

    private suspend fun sql(text: String) = db.useWriterConnection { it.usePrepared(text) { row -> row.step() } }

    /** Ein Fehler auf dem Handy, der nur diese Mail trifft. @return macht ihn rückgängig */
    private suspend fun breakHere(mail: Mail, random: Random): Pair<String, suspend () -> Unit>? {
        val draft = mail.id?.let { dao.byId(it) }
        val kinds = listOfNotNull(
            "Datenbank voll", "Datenbank klemmt beim Senden".takeIf { draft?.state == DraftState.WAITING }, "Anhang unlesbar".takeIf { draft != null && dao.attachments(draft.id).isNotEmpty() },
            "Verweis unlesbar".takeIf { draft != null && draft.state != DraftState.ACCEPTED }, "Ablage belegt".takeIf { mail.recall != null },
        )
        val kind = kinds.random(random)
        when (kind) {
            "Datenbank voll", "Datenbank klemmt beim Senden" -> {
                val at = if (draft != null) "draft WHEN OLD.id = ${draft.id}" + (if (kind == "Datenbank voll") "" else " AND NEW.state = 'running'") else "recall WHEN OLD.`key` = '${mail.recall!!.key}'"
                sql("CREATE TRIGGER stoerung BEFORE UPDATE ON $at BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END")
                return kind to { sql("DROP TRIGGER stoerung") }
            }
            "Anhang unlesbar" -> {
                val file = File(dao.attachments(draft!!.id).single().storedPath!!)
                file.delete()
                file.mkdirs()
                return kind to { file.delete(); file.writeText("Inhalt") }
            }
            "Verweis unlesbar" -> {
                sql("UPDATE draft SET original = 'kein JSON', sourceMailId = NULL WHERE id = ${draft!!.id}")
                return kind to { sql("UPDATE draft SET original = NULL WHERE id = ${draft.id}") }
            }
            else -> {
                val at = files.scratch("zurueckgeholt-${mail.recall!!.key}.json").apply { mkdirs(); resolve("belegt").writeText("x") }
                return kind to { at.deleteRecursively() }
            }
        }
    }

    @Test
    fun `Ein beliebiger Fehler bei einer Mail hält keine andere auf`() = runBlocking {
        val met = HashMap<String, Int>()
        repeat(ROUNDS) { round ->
            val random = Random(round)
            val mails = everyKind()
            val one = mails[round % mails.size]
            val marks = one.marks()
            // Ab der wievielten Anfrage zu dieser Mail, und ob es danach wieder geht.
            val from = listOf(0, 0, 0, 1, 1, 2).random(random)
            val once = random.nextInt(4) == 0
            val executed = random.nextBoolean()
            val (fault, answer) = answers.random(random)
            val here = if (random.nextInt(3) == 0) breakHere(one, random) else null
            var seen = 0
            var hits = 0
            val meddle = { request: RecordedRequest ->
                // Was mehrere zusammen fragt, kann auch an einer einzelnen scheitern.
                if (here != null || request.url.encodedPath == "/api/accounts" || marks.none { it in text(request) }) null
                else (seen++).let { n -> if (n < from || once && n > from) null else answer.also { hits++ } }
            }
            if (executed) sending.after = meddle else sending.instead = meddle
            val hint = "Runde $round: ${one.name}, ${here?.first ?: "$fault ab Anfrage $from${if (once) " einmal" else ""}${if (executed) ", ausgeführt" else ""}"}"
            val state = try {
                sender.drain().state
            } catch (e: Exception) {
                throw AssertionError("$hint: Der Durchgang brach ab", e)
            }
            if (hits > 0 || here != null) met.merge(here?.first ?: fault, 1, Int::plus)
            for (mail in mails) if (mail !== one) assertTrue("$hint: „${mail.name}“ blieb liegen ($state)", mail.done())
            if (here?.first != "Datenbank voll") assertTrue("$hint: $state", state != Drained.OFFLINE)

            // Danach geht es wieder, und keine kam zweimal an.
            sending.after = { null }
            sending.instead = { null }
            here?.second?.invoke()
            settle(8)
            for (mail in mails) assertTrue("$hint: „${mail.name}“ ${count(mail.name)}-mal", count(mail.name) <= mail.mayBeDelivered)
            for (mail in mails) if (mail !== one && mail.mayBeDelivered == 1 && mail.name != "Unklar") assertEquals("$hint: „${mail.name}“", 1, count(mail.name))

            dao.deleteAll()
            dao.deleteRecalls()
            sending.sends.clear()
            sending.drafts.keys.toList().forEach(sending::drop)
            sending.delivered.clear()
            sync.syncAll()
        }
        println("Getroffen: $met")
        assertTrue("Zu wenig ausprobiert: $met", met.size >= minOf(ROUNDS / 3, 15))
    }

    @Test
    fun `Ist hmelj wirklich nicht da, endet der Durchgang und niemand wartet deshalb länger`() = runBlocking {
        val id = write("Erste").also { queue(it) }
        write("Zweite").also { queue(it) }
        var asked = 0
        sending.instead = { asked++; FakeServer.HANG_UP }
        assertEquals(Drained.OFFLINE, sender.drain().state)
        assertEquals("Die Mail und die Gegenprobe", 2, asked)
        assertEquals(0L, dao.byId(id)!!.notBefore)
        assertNull(troubleOf(dao.byId(id)!!))
        sending.instead = { json("{}", 401) }
        assertEquals(Drained.SIGNED_OUT, sender.drain().state)
    }

    @Test
    fun `Antwortet hmelj nur bei einer Mail nie, steht das nach einigen Versuchen da`() = runBlocking {
        val id = write("Klemmt").also { queue(it) }
        sending.instead = { request -> FakeServer.HANG_UP.takeIf { "Klemmt" in text(request) } }
        val waits = ArrayList<Long>()
        repeat(4) {
            sender.drain()
            val draft = dao.byId(id)!!
            waits += draft.notBefore - clock
            assertEquals(DraftState.WAITING, draft.state)
            if (it < 2) assertNull("Ein Schluckauf ist noch keine Meldung", troubleOf(draft)) else assertEquals("Der Server ist da, antwortet hier aber nicht.", troubleOf(draft))
            clock = draft.notBefore
        }
        assertEquals("Die Pausen wachsen", waits.distinct().sorted(), waits)
        sending.instead = { null }
        settle(2)
        assertEquals(1, count("Klemmt"))
    }

    @Test
    fun `Ein volles Handy heißt voll und nicht offline`() = runBlocking {
        assertEquals(DraftError.PHONE_FULL, Trouble.of(IOException("write failed", IOException("ENOSPC (No space left on device)"))).error)
        val id = write("Voll").also { queue(it) }
        write("Danach").also { queue(it) }
        sql("CREATE TRIGGER voll BEFORE UPDATE ON draft WHEN OLD.id = $id AND NEW.state = 'running' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END")
        assertEquals(Drained.LATER, sender.drain().state)
        assertEquals("Gleich beim ersten Mal", "Das Handy ist voll. Schaffe Platz.", troubleOf(dao.byId(id)!!))
        assertTrue(isQueued("Danach"))
    }

    @Test
    fun `Für eine eigene Mail braucht das Zurückholen keinen Platz`() = runBlocking {
        val id = write("Groß").also { attach(it, "groß.txt"); queue(it, clock + 86_400_000) }
        sender.drain()
        assertEquals(1, dao.recall(id, discard = false))
        // Kein Weg, etwas abzulegen: An der Stelle der Ablage liegt ein Ordner für jeden Schlüssel, den es gibt.
        sending.during = { method, _ -> if (method == "DELETE") runBlocking { dao.recallOf(id)?.let { files.scratch("zurueckgeholt-${it.key}.json").mkdirs() } } }
        sender.drain()
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
    }

    // Anhänge, die niemand entfernt hat

    @Test
    fun `Fehlt ein Anhang, den niemand entfernt hat, geht nichts hinaus`() = runBlocking {
        val id = write("Mit Anhang")
        attach(id, "a.txt")
        sql("DELETE FROM draft_attachment WHERE draftId = $id")
        queue(id)
        settle(2)
        assertTrue(sending.sends.isEmpty())
        val draft = dao.byId(id)!!
        assertEquals(DraftState.FAILED to DraftError.FILE_MISSING, draft.state to draft.error)
        assertTrue(reasonOf(draft), reasonOf(draft).startsWith("Ein Anhang fehlt auf dem Handy."))
        // Auch die vollständige Fassung am Server ersetzt er nicht.
        val other = write("Entwurf mit Anhang")
        attach(other, "b.txt")
        drafts.closed(other)
        settle(1)
        change(other, "Später")
        sql("DELETE FROM draft_attachment WHERE draftId = $other")
        sender.drain()
        assertEquals(1, sending.drafts.values.single().body["attachments"].toString().split("b.txt").size - 1)
    }

    @Test
    fun `Entfernt, ersetzt oder abgenickt geht sie hinaus`() = runBlocking {
        val removed = write("Entfernt").also { attach(it, "a.txt"); dao.removeAttachment(it, 0, clock) }
        assertNull(drafts.missing(removed))
        queue(removed)
        val replaced = write("Ersetzt").also { attach(it, "alt.txt") }
        File(dao.attachments(replaced).single().storedPath!!).delete()
        assertEquals(listOf("alt.txt"), drafts.missing(replaced)!!.names)
        dao.dropMissing(replaced, drafts.missing(replaced)!!.positions, without = false, clock)
        assertEquals("Gesagt ist es, vergessen nicht", 1, drafts.missing(replaced)!!.count)
        attach(replaced, "neu.txt")
        assertNull(drafts.missing(replaced))
        queue(replaced)
        val without = write("Ohne").also { attach(it, "a.txt"); attach(it, "b.txt") }
        File(dao.attachments(without).first().storedPath!!).delete()
        dao.dropMissing(without, drafts.missing(without)!!.positions, without = true, clock)
        queue(without)
        settle(2)
        assertEquals(listOf("Entfernt", "Ersetzt", "Ohne"), sending.delivered.sorted())
        assertEquals(1, sending.sends.values.single { it.subject == "Ohne" }.body["attachments"].toString().split("filename").size - 1)
    }

    private companion object {
        val ROUNDS = (System.getenv("HMELJ_ROUNDS")?.toIntOrNull()?.times(4) ?: 22).coerceAtMost(600)
    }
}
