package com.hmelj.app

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.FakeSending.Companion.text
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.session.SessionCookies
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.login.SignIn
import com.hmelj.app.login.SignInResult
import com.hmelj.app.sync.ComposeDocuments
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.MailSender
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.Recalls
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.ui.editor.RichHtml
import java.io.File
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.UUID
import kotlin.random.Random
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Senden gegen den richtigen hmelj-Server und einen nachgebauten Mailserver, der an jeder
 * Stelle ausfällt. Läuft nur auf Wunsch:
 *
 *     node --openssl-legacy-provider android-native/test-server/senden.mjs 4720
 *     HMELJ_SENDESERVER=http://127.0.0.1:4720 ./gradlew testDebugUnitTest --tests '*RealSendingTest'
 */
@RunWith(RobolectricTestRunner::class)
class RealSendingTest {
    private val address = System.getenv("HMELJ_SENDESERVER").orEmpty()
    private val context = ApplicationProvider.getApplicationContext<Application>()
    private val db = HmeljDatabase.inMemory(context)
    private val dao get() = db.drafts()
    private val files = DraftFiles(context)
    private lateinit var client: ServerClient
    private lateinit var sync: MailSync
    private lateinit var drafts: Drafts
    private lateinit var content: ContentLoader
    private lateinit var sender: MailSender
    private val run = UUID.randomUUID().toString().take(6)
    private lateinit var account: String

    @Before
    fun setUp() = runBlocking {
        assumeTrue("HMELJ_SENDESERVER ist nicht gesetzt", address.isNotEmpty())
        steer("frist?s=0")
        signIn()
        restart()
        assertEquals(SyncOutcome.DONE, sync.syncAll())
        account = db.accounts().all().single().id
        val identities = client.get("api/identities", JsonElement.serializer()) as ServerResult.Success
        db.accounts().putDocument(ServerDocumentEntity(Drafts.IDENTITIES, identities.value.toString(), 0))
    }

    @After
    fun tearDown() = db.close()

    private suspend fun signIn() {
        val session = (SignIn().withPassword("$address/".toHttpUrl(), "kevin", "ein-passwort") as SignInResult.Done).session
        val base = session.server.toHttpUrl()
        client = ServerClient(base, SessionCookies(base, session.cookies))
    }

    /** Ein neuer Prozess der App. */
    private fun restart() {
        sync = MailSync(db, { client })
        drafts = Drafts(db, files)
        content = ContentLoader(db, MailRepository(db), FileStore(context), { client }, { true }, { true })
        sender = MailSender(db, drafts, files, { client }, content::loadNow, content::loadAttachment)
    }

    private fun steer(what: String): JsonObject = ServerJson.parseToJsonElement(URL("$address/_pruefstand/$what").readText()).let { it as? JsonObject ?: JsonObject(mapOf("list" to it)) }
    private fun state(subject: String) = steer("stand?subject=${URLEncoder.encode(subject, "UTF-8")}")
    private fun count(subject: String) = state(subject)["count"]!!.jsonPrimitive.int

    private suspend fun write(subject: String) = drafts.blank(account, Prefill(to = "nora@test.example", subject = subject, text = "Hallo Nora")).also { drafts.open += it }

    private suspend fun queue(id: Long, at: Long? = null) {
        drafts.open -= id
        assertEquals(1, dao.queue(id, UUID.randomUUID().toString(), at, System.currentTimeMillis()))
    }

    /** Die App versucht es, bis es nichts mehr zu tun gibt. Null: gesendet und weg, sonst der Zustand. */
    private suspend fun finish(id: Long): String? {
        repeat(2_400) {
            dao.retryNow()
            sender.drain()
            val state = dao.byId(id)?.state
            if (state == null || state in listOf(DraftState.UNCLEAR, DraftState.FAILED, DraftState.PARTLY, DraftState.EDITING)) return state
            delay(100)
        }
        error("Nach vier Minuten noch ${dao.byId(id)}")
    }

    @Test
    fun `Der Mailserver oder hmelj fällt an jeder Stelle aus, angekommen ist genau eine`() = runBlocking {
        val saw = ArrayList<String>()
        for (at in listOf("auth", "rcpt", "data", "content", "accepted")) for (how in listOf("kill", "drop", "hang")) {
            val subject = "$run $at $how"
            val id = write(subject)
            steer("fehler?at=$at&how=$how")
            queue(id)
            repeat(15) {
                dao.retryNow()
                sender.drain()
                delay(100)
            }
            // hmelj startet neu, die App auch. Vorher ist der Fehler sicher eingetreten.
            steer("neu")
            restart()
            var end = finish(id)
            saw += "$at/$how: ${end ?: "gesendet"}, ${count(subject)} angekommen"
            val before = count(subject)
            assertTrue("$subject: $end, $before", before <= 1 && (end != null || before == 1))
            if (end == DraftState.UNCLEAR) {
                assertEquals("<div>Hallo Nora</div>", dao.byId(id)!!.bodyHtml)
                // Der Nutzer sieht nach. Ist sie nicht angekommen, sendet er noch einmal.
                if (before == 0) {
                    assertEquals(subject, 1, dao.repeat(id))
                    end = finish(id)
                    assertNull("$subject: $end", end)
                }
            }
            assertEquals(subject, 1, count(subject))
        }
        println(saw.joinToString("\n", prefix = "ERGEBNIS\n"))
    }

    @Test
    fun `Anfrage oder Antwort geht unterwegs verloren, angekommen ist genau eine`() = runBlocking {
        for (what in listOf("request", "response")) for (times in 1..3) {
            val subject = "$run $what $times"
            val id = write(subject)
            steer("verliere?path=/api/send&what=$what&times=$times")
            queue(id)
            sender.drain()
            assertEquals("Der Nutzer sieht, dass sie noch wartet", DraftState.WAITING, dao.byId(id)!!.state)
            assertNull(finish(id))
            assertEquals(subject, 1, count(subject))
        }
        steer("verliere")
        Unit
    }

    @Test
    fun `Android beendet die App irgendwann beim Senden, angekommen ist genau eine`() = runBlocking {
        for ((i, ms) in listOf(0L, 1, 3, 5, 8, 12, 20, 35, 60, 100, 200, 400).withIndex()) {
            val subject = "$run Ende $i"
            val id = write(subject)
            queue(id)
            val sending = launch(Dispatchers.IO) { sender.drain() }
            delay(ms)
            sending.cancel()
            sending.join()
            restart()
            assertNull(finish(id))
            assertEquals("$subject nach $ms ms", 1, count(subject))
        }
    }

    @Test
    fun `Rechtzeitig zurückgenommen kommt sie nicht an, auch ohne Antwort vom Server`() = runBlocking {
        steer("frist?s=5")
        for (what in listOf("", "request", "response")) {
            val subject = "$run zurück $what"
            val id = write(subject)
            if (what.isNotEmpty()) steer("verliere?path=/api/send&what=$what&times=1")
            queue(id)
            sender.drain()
            if (dao.takeBack(id) == 0) dao.recall(id, discard = false)
            sender.drain()
            assertEquals(subject, DraftState.EDITING, dao.byId(id)!!.state)
        }
        delay(7_000)
        for (what in listOf("", "request", "response")) assertEquals(0, count("$run zurück $what"))
    }

    @Test
    fun `Text, Signatur, Zitat und Anhang kommen unverändert an, der Entwurf verschwindet`() = runBlocking {
        val subject = "$run Inhalt"
        val bytes = Random(7).nextBytes(300_000)
        val quote = """<div class="quoted-block"><br><div class="quote-header">Am Montag schrieb Nora:</div><blockquote style="${RichHtml.QUOTE_STYLE}"><table border="1"><tbody><tr><td style="color:red">A &amp; B</td></tr></tbody></table><img src="https://x.example/a.png"></blockquote></div>"""
        val id = write(subject)
        val draft = dao.byId(id)!!
        assertNotNull("Die Signatur des Kontos steht von selbst darunter", draft.signatureHtml)
        val taken = (files.store(bytes.inputStream(), "Plan für Mai.bin", "application/octet-stream") as DraftFiles.Outcome.Done).file
        dao.addAttachment(DraftAttachmentEntity(id, 0, taken.name, taken.mimeType, taken.size, storedPath = taken.path), System.currentTimeMillis())
        dao.insert(draft.copy(id = 0, quoteHtml = quote, bodyHtml = "<div><b>Hallo</b> Nora</div><ul><li>eins</li></ul>", serverDraftId = UUID.randomUUID().toString(), sendKey = UUID.randomUUID().toString(), savedAt = null), dao.attachments(id)).let { full ->
            drafts.closed(full)
            sender.drain()
            assertEquals("Erst als Entwurf am Server", 1, state(subject)["drafts"]!!.jsonPrimitive.int)
            queue(full)
            assertNull(finish(full))
        }
        val mail = steer("mail?subject=${URLEncoder.encode(subject, "UTF-8")}")
        val html = mail.text("html")
        assertTrue(html, quote in html)
        assertTrue(html, draft.signatureHtml!! in html)
        assertTrue(html, "<div><b>Hallo</b> Nora</div><ul><li>eins</li></ul>" in html)
        assertFalse("hmelj-remote" in html)
        val hash = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        assertEquals("""[{"name":"Plan für Mai.bin","sha256":"$hash"}]""", mail["attachments"]!!.jsonArray.toString())
        repeat(30) { if (state(subject)["drafts"]!!.jsonPrimitive.int > 0) delay(200) }
        assertEquals("Der Entwurf ist weg", 0, state(subject)["drafts"]!!.jsonPrimitive.int)
    }

    @Test
    fun `Geplant steht sie in der Liste des Servers, lässt sich vorziehen und bringt die Erinnerung mit`() = runBlocking {
        val subject = "$run geplant"
        val documents = ComposeDocuments(db, { client })
        val id = drafts.blank(account, Prefill(to = "nora@test.example", subject = subject, text = "Hallo"))
        dao.insert(dao.byId(id)!!.copy(id = 0, followUpDays = 3, serverDraftId = UUID.randomUUID().toString(), sendKey = UUID.randomUUID().toString())).let { planned ->
            queue(planned, System.currentTimeMillis() + 86_400_000)
            sender.drain()
            val waiting = dao.byId(planned)!!
            assertEquals(DraftState.ACCEPTED, waiting.state)
            assertTrue(documents.refresh(ComposeDocuments.MOVING))
            val listed = db.accounts().document(Drafts.SCHEDULED)!!.json.let(ServerJson::parseToJsonElement).jsonArray.map { it.jsonObject }.single { it.text("subject") == subject }
            assertEquals(waiting.sendId, listed.text("id"))
            assertEquals(0, count(subject))
            val moved = client.patch("api/scheduled/${waiting.sendId}", JsonObject(mapOf("sendAt" to kotlinx.serialization.json.JsonPrimitive(System.currentTimeMillis()))), JsonElement.serializer())
            assertTrue("$moved", moved is ServerResult.Success)
            dao.newTime(planned, null)
            assertNull(finish(planned))
        }
        assertEquals(1, count(subject))
        repeat(20) {
            documents.refresh(listOf(Drafts.FOLLOW_UPS))
            if (subject in db.accounts().document(Drafts.FOLLOW_UPS)!!.json) return@runBlocking
            delay(200)
        }
        error("Keine Erinnerung für $subject")
    }

    @Test
    fun `Eine am Desktop geplante Mail kommt mit Anhang aufs Handy, auch wenn Antworten fehlen`() = runBlocking {
        val probe = client.delete("api/scheduled/${UUID.randomUUID()}?key=${UUID.randomUUID()}", JsonElement.serializer()) as ServerResult.Rejected
        assumeTrue("Dieser Server kennt das wiederholbare Zurückholen nicht", probe.code == Recalls.GONE)
        val identity = ServerJson.parseToJsonElement(db.accounts().document(Drafts.IDENTITIES)!!.json).jsonArray.first().jsonObject.text("id")
        for (what in listOf("", "request", "response")) {
            val subject = "$run Desktop $what"
            val mail = ServerJson.parseToJsonElement(
                """{"identityId":"$identity","to":"nora@test.example","subject":"$subject","html":"<div>Vom Desktop</div>","text":"Vom Desktop",
                   "sendAt":${System.currentTimeMillis() + 86_400_000},"attachments":[{"filename":"Liste.txt","contentType":"text/plain","contentBase64":"SW5oYWx0"}]}""",
            )
            val planned = client.post("api/send", mail, JsonElement.serializer(), JsonElement.serializer())
            assertTrue("$planned", planned is ServerResult.Success)
            val listed = (client.get("api/scheduled", JsonElement.serializer()) as ServerResult.Success).value.jsonArray.map { it.jsonObject }
            val serverId = listed.single { it.text("subject") == subject }.text("id")
            val preview = (client.get("api/scheduled/$serverId", JsonObject.serializer()) as ServerResult.Success).value
            dao.putRecall(RecallEntity(UUID.randomUUID().toString(), serverId, open = true, preview = preview.toString(), subject = subject, createdAt = System.currentTimeMillis()))
            // Mehr als einmal: Reißt eine Verbindung, die schon offen war, versucht OkHttp es selbst noch einmal.
            if (what.isNotEmpty()) steer("verliere?path=/api/scheduled/$serverId&what=$what&times=5")
            sender.drain()
            if (what.isNotEmpty()) {
                assertTrue("Ohne Antwort gibt es noch keinen Entwurf", dao.all().none { it.subject == subject })
                // Dazwischen enden App und Server.
                restart()
                steer("neu")
                // Auch die Bestätigung geht einmal verloren.
                steer("verliere?path=/api/scheduled/$serverId/recalled&what=response&times=1")
            }
            repeat(100) {
                if (dao.recalls().isEmpty()) return@repeat
                sender.drain()
                delay(200)
            }
            assertEquals("Der Server hat seine Kopie gelöscht", 0, dao.recalls().size)
            val draft = dao.all().single { it.subject == subject }
            assertEquals("<div>Vom Desktop</div>", draft.bodyHtml)
            assertEquals("Inhalt", File(dao.attachments(draft.id).single().storedPath!!).readText())
            assertEquals(DraftState.EDITING, draft.state)
            assertEquals(0, count(subject))
        }
        val left = (client.get("api/scheduled", JsonElement.serializer()) as ServerResult.Success).value.jsonArray
        assertTrue("$left", left.none { "$run Desktop" in it.toString() })
    }
}
