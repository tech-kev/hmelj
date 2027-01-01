package com.hmelj.app

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.OpenedDraft
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.WirePerson
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.FakeSending.Companion.text
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.LoadOutcome
import com.hmelj.app.sync.MailNews
import com.hmelj.app.sync.MailSender
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.ui.compose.reasonOf
import java.io.File
import java.util.UUID
import kotlin.random.Random
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Der Weg einer geschriebenen Mail vom Handy zum Server, mit allem, was unterwegs schiefgeht. */
@RunWith(RobolectricTestRunner::class)
class MailSenderTest {
    private companion object {
        val ROUNDS = System.getenv("HMELJ_ROUNDS")?.toIntOrNull() ?: 25
    }

    private val context = ApplicationProvider.getApplicationContext<Application>()
    private val server = FakeServer()
    private var clock = 1_800_000_000_000L
    private val sending = FakeSending(server) { clock }
    private val db = HmeljDatabase.inMemory(context)
    private val dao get() = db.drafts()
    private val files = DraftFiles(context)
    private lateinit var client: ServerClient
    private lateinit var sync: MailSync
    private lateinit var drafts: Drafts
    private lateinit var content: ContentLoader
    private lateinit var sender: MailSender
    private var signedIn = true

    @Before
    fun setUp() = runBlocking {
        server.folder("INBOX")
        server.folder("Trash", specialUse = "\\Trash")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient"))
        server.attachments["INBOX" to 1] = ServerJson.parseToJsonElement("""[{"index":0,"filename":"Plan.txt","contentType":"text/plain","size":12}]""").jsonArray
        server.web.start()
        client = ServerClient(server.web.url("/"))
        db.accounts().putDocument(ServerDocumentEntity(Drafts.IDENTITIES, ServerJson.encodeToString(ListSerializer(WireIdentity.serializer()), listOf(WireIdentity("i", "Alex", "alex@post.example", "K", default = true))), 0))
        restart()
        assertEquals(SyncOutcome.DONE, sync.syncAll())
    }

    /** Ein neuer Prozess: Nur Datenbank und Dateien bleiben. */
    private fun restart() {
        sync = MailSync(db, { client })
        drafts = Drafts(db, files, { clock })
        content = ContentLoader(db, MailRepository(db), FileStore(context), { client }, { true }, { true })
        sender = MailSender(db, drafts, files, { client.takeIf { signedIn } }, content::loadNow, content::loadAttachment, now = { clock })
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private suspend fun write(subject: String, text: String = "Hallo"): Long {
        val id = drafts.blank("K", Prefill(to = "nora@post.example", subject = subject, text = text))
        drafts.open += id
        return id
    }

    private suspend fun queue(id: Long, at: Long? = null, resend: String? = null) {
        assertEquals(1, dao.queue(id, UUID.randomUUID().toString(), at, clock, resend))
        drafts.open -= id
    }

    private suspend fun change(id: Long, text: String) {
        clock += 1_000
        update(dao.byId(id)!!.copy(bodyHtml = "<div>$text</div>", updatedAt = clock))
    }

    private suspend fun update(draft: DraftEntity) = dao.saveContent(
        com.hmelj.app.data.db.DraftContent(
            draft.id, draft.accountId, draft.identityId, draft.fromAddress, draft.fromName, draft.recipientsTo, draft.recipientsCc, draft.recipientsBcc, draft.subject, draft.bodyHtml, draft.bodyStyle,
            draft.signatureHtml, draft.signatureId, draft.quoteHtml, draft.quoteAbove, draft.priority, draft.requestReceipt, draft.followUpDays, draft.updatedAt,
        ),
    )

    /** Lässt die Zeit laufen, bis nichts mehr von selbst weitergeht. */
    private suspend fun settle(rounds: Int = 30) = repeat(rounds) {
        clock += 1_000_000
        sending.tick()
        sender.drain()
        sync.syncAll()
    }

    private fun count(subject: String) = sending.delivered.count { it == subject }

    // Genau einmal

    @Test
    fun `Gesendet kommt sie einmal an und verschwindet vom Handy erst danach`() = runBlocking {
        val id = write("Eins")
        queue(id)
        sender.drain()
        assertEquals("Der Server hat sie, der Mailserver noch nicht: Der Text bleibt", DraftState.ACCEPTED, dao.byId(id)!!.state)
        assertEquals(0, count("Eins"))
        settle(2)
        assertEquals(1, count("Eins"))
        assertNull(dao.byId(id))
        val body = sending.sends.values.single().body
        assertEquals("nora@post.example", body.text("to"))
        assertEquals("<div class=\"compose-body\"><div>Hallo</div></div>", body.text("html"))
        assertEquals("Hallo", body.text("text"))
        assertEquals("i", body.text("identityId"))
    }

    @Test
    fun `Zweimal getippt sendet einmal`() = runBlocking {
        val id = write("Doppelt")
        queue(id)
        assertEquals(0, dao.queue(id, UUID.randomUUID().toString(), null, clock))
        settle(2)
        assertEquals(1, count("Doppelt"))
    }

    @Test
    fun `Ohne Netz bleibt sie im Postausgang und geht danach einmal hinaus`() = runBlocking {
        val id = write("Flugmodus")
        queue(id)
        server.fault = { FakeServer.HANG_UP }
        // Sogar die Anfrage selbst kommt nicht durch.
        sending.refuse = FakeServer.json(ServerJson.parseToJsonElement("{}"), 503)
        repeat(3) {
            assertNotEquals(Drained.EMPTY, sender.drain().state)
            assertEquals(DraftState.WAITING, dao.byId(id)!!.state)
            restart()
        }
        server.fault = { null }
        sending.refuse = null
        settle(3)
        assertEquals(1, count("Flugmodus"))
    }

    @Test
    fun `Verlorene Antwort und Prozessende nach dem Senden führen nicht zur zweiten Mail`() = runBlocking {
        val id = write("Verloren")
        queue(id)
        sending.lose = { _, path -> path == "/api/send" }
        assertEquals(Drained.OFFLINE, sender.drain().state)
        assertTrue("Der Server kann sie haben", dao.byId(id)!!.handed)
        // Android beendet die App mitten im nächsten Versuch.
        dao.begin(id)
        restart()
        sending.lose = { _, _ -> false }
        settle(3)
        assertEquals(1, count("Verloren"))
        assertEquals(1, sending.sends.size)
        assertNull(dao.byId(id))
    }

    @Test
    fun `Ohne gültige Sitzung geht nichts verloren`() = runBlocking {
        val id = write("Abgelaufen")
        queue(id)
        sending.refuse = FakeServer.json(ServerJson.parseToJsonElement("""{"error":"x"}"""), 401)
        assertEquals(Drained.SIGNED_OUT, sender.drain().state)
        signedIn = false
        assertEquals(Drained.SIGNED_OUT, sender.drain().state)
        assertEquals(DraftState.WAITING, dao.byId(id)!!.state)
        signedIn = true
        sending.refuse = null
        settle(2)
        assertEquals(1, count("Abgelaufen"))
    }

    @Test
    fun `Unklares sendet die App nie von selbst noch einmal`() = runBlocking {
        sending.outcome = { "unclear" }
        val id = write("Unklar")
        queue(id)
        settle(20)
        restart()
        settle(5)
        assertEquals("Einmal beim Mailserver, und das weiß niemand", 1, count("Unklar"))
        val draft = dao.byId(id)!!
        assertEquals(DraftState.UNCLEAR, draft.state)
        assertTrue(reasonOf(draft), "Vielleicht kam sie trotzdem an" in reasonOf(draft))
        // Erst der Nutzer entscheidet.
        sending.outcome = { "sent" }
        assertEquals(1, dao.repeat(id))
        settle(3)
        assertEquals(2, count("Unklar"))
        assertNull(dao.byId(id))
    }

    @Test
    fun `Gescheitertes ist sichtbar, behält den Text und lässt sich verbessern`() = runBlocking {
        sending.outcome = { "failed" }
        val id = write("Abgelehnt", "Wichtig")
        queue(id)
        settle(3)
        val failed = dao.byId(id)!!
        assertEquals(DraftState.FAILED, failed.state)
        assertEquals("Der Mailserver hat sie abgelehnt: 550 Mailbox unavailable.", reasonOf(failed))
        assertEquals("<div>Wichtig</div>", failed.bodyHtml)
        assertNotNull("Die Fassung, die der Server abgelegt hat, wird beim nächsten Mal ersetzt", failed.serverUid)
        sending.outcome = { "sent" }
        queue(id)
        settle(3)
        assertEquals(1, count("Abgelehnt"))
        assertEquals("Kein Rest unter den Entwürfen", 0, sending.drafts.size)
    }

    @Test
    fun `Schon am Desktop verschickt, dann fragt die App`() = runBlocking {
        val id = write("Schicksal")
        sending.decide(dao.byId(id)!!.serverDraftId, "sent")
        queue(id)
        settle(3)
        val draft = dao.byId(id)!!
        assertEquals(DraftError.FATE, draft.error)
        assertTrue("schon von einem anderen Gerät" in reasonOf(draft))
        assertEquals(0, count("Schicksal"))
        queue(id, resend = draft.resend)
        settle(3)
        assertEquals(1, count("Schicksal"))
    }

    @Test
    fun `Bei einzelnen Abgelehnten geht die zweite Mail nur an sie`() = runBlocking {
        sending.outcome = { if (count("Teils") == 0) "partly" else "sent" }
        val id = write("Teils")
        queue(id)
        settle(3)
        val draft = dao.byId(id)!!
        assertEquals(DraftState.PARTLY, draft.state)
        assertEquals("weg@post.example", draft.errorText)
        assertEquals(1, dao.onlyFor(id, draft.errorText!!, UUID.randomUUID().toString(), UUID.randomUUID().toString(), clock))
        queue(id)
        settle(3)
        assertEquals(listOf("nora@post.example", "weg@post.example"), sending.sends.values.map { it.body.text("to") })
    }

    // Zurücknehmen und planen

    @Test
    fun `Zurückgenommen geht sie nicht hinaus und ist wieder ein Entwurf`() = runBlocking {
        sending.undoMs = 20_000
        val id = write("Zurück")
        queue(id)
        sender.drain()
        assertEquals(1, dao.recall(id, discard = false))
        sender.drain()
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
        drafts.open += id
        settle(3)
        assertEquals(0, count("Zurück"))
        // Danach ist es eine neue Mail mit neuem Schlüssel.
        queue(id)
        settle(3)
        assertEquals(1, count("Zurück"))
    }

    @Test
    fun `Zurücknehmen gilt auch, wenn die Antwort auf das Senden fehlte`() = runBlocking {
        sending.undoMs = 60_000
        val id = write("Zurück offline")
        queue(id)
        sending.lose = { _, _ -> true }
        sender.drain()
        assertEquals("Sie kann beim Server sein, deshalb nicht einfach öffnen", 0, dao.takeBack(id))
        dao.recall(id, discard = false)
        sender.drain()
        assertEquals(DraftState.RECALLING, dao.byId(id)!!.state)
        restart()
        sending.lose = { _, _ -> false }
        sender.drain()
        assertEquals(DraftState.EDITING, dao.byId(id)!!.state)
        assertEquals("cancelled", sending.sends.values.single().state)
        settle(3)
        assertEquals(0, count("Zurück offline"))
    }

    @Test
    fun `Zu spät zurückgenommen sagt die App das und behält keinen Entwurf`() = runBlocking {
        val news = ArrayList<MailNews>()
        val listening = launch(start = CoroutineStart.UNDISPATCHED) { sender.news.collect { news += it } }
        val id = write("Zu spät")
        queue(id)
        sender.drain()
        sending.tick()
        dao.recall(id, discard = false)
        sender.drain()
        kotlinx.coroutines.yield()
        assertEquals(listOf(MailNews.ALREADY_SENT), news)
        assertNull(dao.byId(id))
        assertEquals(1, count("Zu spät"))
        listening.cancel()
    }

    @Test
    fun `Geplant wartet beim Server und lässt sich verschieben`() = runBlocking {
        val at = clock + 86_400_000
        val id = write("Morgen")
        queue(id, at)
        assertEquals("Noch nicht unterwegs: Die Zeit ändert sich nur hier", 1, dao.changeTime(id, at + 1))
        sender.drain()
        sending.tick()
        val draft = dao.byId(id)!!
        assertEquals(DraftState.ACCEPTED, draft.state)
        assertEquals(at + 1, draft.sendAt)
        assertEquals(0, count("Morgen"))
        clock = at + 2
        settle(2)
        assertEquals(1, count("Morgen"))
        assertNull(dao.byId(id))
    }

    // Was in der Mail steht

    @Test
    fun `Allen antworten nimmt alle mit, aber weder mich noch jemanden doppelt`() = runBlocking {
        val mail = db.mails().byMessageId("K", "m1").single().id
        assertEquals(LoadOutcome.DONE, content.loadNow(mail))
        val source = drafts.source(mail)!!.let { source ->
            source.copy(details = source.details.copy(
                from = listOf(WirePerson("Nora", "nora@post.example")), replyTo = listOf(WirePerson("Team", "team@post.example")),
                to = listOf(WirePerson("Ich", "ALEX@post.example"), WirePerson("Kim", "Kim@Post.example")), cc = listOf(WirePerson("Bo, der Zweite", "bo@post.example"), WirePerson("Kim", "kim@post.example")),
            ))
        }
        val one = dao.byId(drafts.reply(source, all = false))!!
        assertEquals("Team <team@post.example>", one.recipientsTo)
        assertEquals("", one.recipientsCc)
        val all = dao.byId(drafts.reply(source, all = true))!!
        assertEquals("Team <team@post.example>", all.recipientsTo)
        assertEquals("Kim <Kim@Post.example>, \"Bo, der Zweite\" <bo@post.example>", all.recipientsCc)
        assertEquals("<m1>", all.inReplyTo)
        queue(all.id)
        settle(2)
        val body = sending.sends.values.single().body
        assertEquals("reply", body["original"]!!.jsonObject.text("kind"))
        assertEquals(all.recipientsCc, body.text("cc"))
    }

    @Test
    fun `Priorität, Lesebestätigung und Erinnerung stehen in der Anfrage, ohne Auswahl fehlen sie`() = runBlocking {
        val plain = write("Schlicht")
        queue(plain)
        settle(2)
        val id = write("Wichtig")
        update(dao.byId(id)!!.copy(priority = "high", requestReceipt = true, followUpDays = 3))
        queue(id)
        settle(2)
        val (first, second) = listOf("Schlicht", "Wichtig").map { subject -> sending.sends.values.single { it.body.text("subject") == subject }.body }
        for (name in listOf("priority", "readReceipt", "followUpDays")) assertFalse(name, name in first)
        assertEquals("high", second.text("priority"))
        assertEquals("true", second["readReceipt"].toString())
        assertEquals("3", second["followUpDays"].toString())
    }

    // Anhänge

    private suspend fun forwarded(): Long {
        val mail = db.mails().byMessageId("K", "m1").single().id
        assertEquals(LoadOutcome.DONE, content.loadNow(mail))
        val id = drafts.forward(drafts.source(mail)!!)
        update(dao.byId(id)!!.copy(recipientsTo = "kim@post.example"))
        return id
    }

    @Test
    fun `Weitergeleitet wird der Anhang als Verweis, das Handy lädt ihn nicht`() = runBlocking {
        val id = forwarded()
        assertEquals("Fwd: Reise nach Trient", dao.byId(id)!!.subject)
        queue(id)
        settle(2)
        val file = sending.sends.values.single().body["attachments"]!!.jsonArray.single().jsonObject
        assertEquals("""{"account":"K","folder":"INBOX","uid":1,"uidv":"1","messageId":"<m1>","index":0}""", file["ref"].toString())
        assertFalse("contentBase64" in file)
        assertTrue(server.files.isEmpty())
        assertEquals("forward", sending.sends.values.single().body["original"]!!.jsonObject.text("kind"))
    }

    @Test
    fun `Ist die Quelle weg, hilft die Kopie vom Handy, sonst steht da, was fehlt`() = runBlocking {
        sending.goneFiles += "INBOX/1/0"
        val id = forwarded()
        queue(id)
        settle(2)
        val draft = dao.byId(id)!!
        assertEquals(DraftState.FAILED, draft.state)
        assertEquals("Der Anhang „Plan.txt“ liegt nicht mehr am Server.", reasonOf(draft))

        assertEquals(LoadOutcome.DONE, content.loadAttachment(dao.attachments(id).single().sourceMailId!!, 0))
        queue(id)
        settle(2)
        val file = sending.sends.values.last().body["attachments"]!!.jsonArray.single().jsonObject
        assertEquals("Inhalt von 0", String(java.util.Base64.getDecoder().decode(file.text("contentBase64"))))
        assertEquals(1, sending.delivered.size)
    }

    @Test
    fun `Eigene Dateien kommen Byte für Byte an`() = runBlocking {
        val bytes = Random(1).nextBytes(200_001)
        val taken = (files.store(bytes.inputStream(), "Bild \"1\".jpg", "image/jpeg") as DraftFiles.Outcome.Done).file
        val id = write("Foto")
        dao.addAttachment(DraftAttachmentEntity(id, 0, taken.name, taken.mimeType, taken.size, storedPath = taken.path), clock)
        queue(id)
        settle(2)
        val file = sending.sends.values.single().body["attachments"]!!.jsonArray.single().jsonObject
        assertTrue(bytes.contentEquals(java.util.Base64.getDecoder().decode(file.text("contentBase64"))))
        assertEquals(taken.name, file.text("filename"))
        assertFalse("Nach dem Senden ist auch die Kopie weg", File(taken.path).exists())
    }

    // Entwürfe

    @Test
    fun `Entwürfe gehen erst nach dem Schließen zum Server, jede Fassung ersetzt die vorige`() = runBlocking {
        val id = write("Entwurf")
        sender.drain()
        assertEquals("Noch offen im Editor", 0, sending.drafts.size)
        assertTrue(drafts.closed(id))
        sender.drain()
        assertEquals(1, sending.drafts.size)
        drafts.open += id
        change(id, "Hallo zwei")
        drafts.closed(id)
        sender.drain()
        assertEquals("<div class=\"compose-body\"><div>Hallo zwei</div></div>", sending.drafts.values.single().body.text("html"))
        // Die Liste zeigt danach die Zeile vom Server, und sie öffnet denselben Entwurf.
        settle(3)
        assertNull("Vom Handy erst weg, wenn die Fassung vom Server hier liegt", dao.byId(id))
        val mail = db.mails().idAt("K", "Drafts", "${sending.drafts.keys.single()}")!!
        val opened = drafts.openServer(mail) as OpenedDraft.Ready
        assertEquals("<div>Hallo zwei</div>", dao.byId(opened.id)!!.bodyHtml)
        // Und gesendet verschwindet er aus den Entwürfen.
        queue(opened.id)
        settle(2)
        assertEquals(0, sending.drafts.size)
        assertEquals(1, count("Entwurf"))
    }

    @Test
    fun `Am Desktop geändert und hier geändert, beide Fassungen bleiben`() = runBlocking {
        val news = ArrayList<MailNews>()
        val listening = launch(start = CoroutineStart.UNDISPATCHED) { sender.news.collect { news += it } }
        val id = write("Konflikt")
        drafts.closed(id)
        sender.drain()
        drafts.open += id
        change(id, "Vom Handy")
        sending.saveElsewhere(sending.drafts.keys.single(), "<div>Vom Desktop</div>")
        drafts.closed(id)
        sender.drain()
        kotlinx.coroutines.yield()
        assertEquals(listOf("Vom Desktop", "Vom Handy"), sending.drafts.values.map { org.jsoup.Jsoup.parse(it.body.text("html")).text() })
        assertEquals(listOf(MailNews.TWO_VERSIONS), news)
        listening.cancel()
    }

    @Test
    fun `Fehlt die Antwort auf das Sichern, bleibt es bei einer Fassung`() = runBlocking {
        val id = write("Einmal")
        drafts.closed(id)
        sending.lose = { _, path -> path == "/api/drafts" }
        sender.drain()
        assertEquals(1, sending.drafts.size)
        sending.lose = { _, _ -> false }
        change(id, "Neuer")
        restart()
        clock += 1_000_000
        sender.drain()
        assertEquals(1, sending.drafts.size)
        assertTrue("Neuer" in sending.drafts.values.single().body.text("html"))
        // Dasselbe, wenn danach gleich gesendet wird.
        sending.lose = { _, path -> path == "/api/drafts" }
        change(id, "Und noch neuer")
        sender.drain()
        sending.lose = { _, _ -> false }
        queue(id)
        settle(3)
        assertEquals(1, count("Einmal"))
        assertEquals(0, sending.drafts.size)
    }

    @Test
    fun `Verworfen ist er erst nach der Frist, und dann überall`() = runBlocking {
        val id = write("Weg")
        drafts.closed(id)
        sender.drain()
        dao.discard(id, clock + 12_000, UUID.randomUUID().toString())
        sender.drain()
        assertEquals("Noch lässt er sich zurückholen", 1, sending.drafts.size)
        assertEquals(1, dao.undiscard(id))
        dao.discard(id, clock + 12_000, UUID.randomUUID().toString())
        clock += 13_000
        sender.drain()
        assertNull(dao.byId(id))
        assertEquals(0, sending.drafts.size)
        assertTrue("Er liegt im Papierkorb", server.mails.keys.any { it.first == "Trash" })
    }

    @Test
    fun `Leeres bleibt nicht liegen, Angefangenes zählt beim Abmelden`() = runBlocking {
        val empty = drafts.blank("K")
        assertFalse(drafts.closed(empty))
        assertNull(dao.byId(empty))
        val id = write("Da")
        assertEquals(1, dao.onlyHere())
        drafts.closed(id)
        sender.drain()
        assertEquals("Am Server gesichert, also geht nichts verloren", 0, dao.onlyHere())
        queue(id)
        assertEquals(1, dao.onlyHere())
        sender.drain()
        assertEquals(0, dao.onlyHere())
    }

    @Test
    fun `Formatiertes vom Desktop öffnet sich nur nach Nachfrage als Text`() = runBlocking {
        val id = write("Bunt")
        drafts.closed(id)
        sender.drain()
        val html = """<div class="compose-body"><table><tr><td><b>A</b></td><td style="color:red">B</td></tr></table></div><div class="quoted-block"><table><tr><td>Zitat</td></tr></table></div>"""
        sending.saveElsewhere(sending.drafts.keys.single(), html)
        drafts.delete(id)
        sync.syncAll()
        val mail = db.mails().idAt("K", "Drafts", "${sending.drafts.keys.single()}")!!
        assertEquals(OpenedDraft.NotLoaded, drafts.openServer(mail))
        content.loadNow(mail)
        assertEquals(OpenedDraft.WouldLose, drafts.openServer(mail))
        assertEquals("Nichts geändert", html, sending.drafts.values.single().body.text("html"))
        val plain = dao.byId((drafts.openServer(mail, plain = true) as OpenedDraft.Ready).id)!!
        assertEquals("Das Zitat behält seine Formatierung", "<div class=\"quoted-block\"><table><tbody><tr><td>Zitat</td></tr></tbody></table></div>", plain.quoteHtml)
        assertTrue(plain.bodyHtml, "A" in plain.bodyHtml && "table" !in plain.bodyHtml)
    }

    // Alles durcheinander

    /**
     * Schreiben, senden, zurücknehmen, verlorene Antworten, Ausfälle und Prozessende in
     * zufälliger Folge. Danach ist jede gesendete Mail genau einmal angekommen, und jeder
     * andere Text liegt noch als Entwurf da.
     */
    @Test
    fun `Was auch passiert, jede Mail kommt genau einmal an und kein Text geht verloren`() = runBlocking {
        repeat(ROUNDS) { round ->
            val random = Random(round)
            val hint = "Runde $round"
            sending.undoMs = if (random.nextBoolean()) 0 else 20_000
            val subjects = (0 until 4).map { "R$round-$it" }
            val ids = subjects.associateWith { write(it, "Text $it") }
            val wanted = HashSet<String>()
            val trace = ArrayList<String>()
            repeat(40) {
                val subject = subjects.random(random)
                val id = ids.getValue(subject)
                when (val step = random.nextInt(10)) {
                    0, 1 -> if (dao.queue(id, UUID.randomUUID().toString(), null, clock) > 0) { drafts.open -= id; wanted += subject; trace += "senden $subject" }
                    2 -> if (dao.takeBack(id) > 0 || dao.recall(id, discard = false) > 0) { trace += "zurück $subject" }
                    3 -> dao.byId(id)?.takeIf { it.state == DraftState.EDITING }?.let { drafts.closed(id) }
                    4 -> if (dao.byId(id)?.state == DraftState.EDITING) { drafts.open += id; change(id, "Text $subject ${random.nextInt(99)}") }
                    5 -> { trace += "neu"; restart() }
                    6 -> clock += random.nextLong(30_000)
                    else -> {
                        val fate = random.nextInt(5)
                        sending.lose = { _, _ -> fate == 0 && random.nextBoolean() }
                        sending.refuse = if (fate == 1) FakeServer.json(ServerJson.parseToJsonElement("{}"), 503) else null
                        trace += "Durchgang $step/$fate"
                        sending.tick()
                        sender.drain()
                        if (random.nextBoolean()) sync.syncAll()
                    }
                }
            }
            sending.lose = { _, _ -> false }
            sending.refuse = null
            restart()
            settle(12)
            for ((subject, id) in ids) {
                val draft = dao.byId(id)
                val context = "$hint, $subject ${draft?.state} gesendet ${count(subject)}, am Server ${sending.drafts.values.count { it.body.text("subject") == subject }}\n${trace.joinToString("\n")}"
                assertTrue("Höchstens einmal: $context", count(subject) <= 1)
                val kept = (draft != null && draft.state == DraftState.EDITING) || sending.drafts.values.any { it.body.text("subject") == subject }
                assertTrue("Angekommen oder noch da: $context", count(subject) == 1 || kept)
                if (count(subject) == 1) assertTrue("Was hinaus ist, steht nicht mehr als offen da: $context", draft == null || draft.state == DraftState.EDITING)
                if (subject !in wanted) assertEquals("Nie ohne den Nutzer: $context", 0, count(subject))
                assertTrue("Nur eine Fassung am Server: $context", sending.drafts.values.count { it.body.text("subject") == subject } <= 1)
            }
        }
    }
}
