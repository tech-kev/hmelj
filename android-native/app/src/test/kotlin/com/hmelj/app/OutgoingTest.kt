package com.hmelj.app

import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.push.OpenRequest
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.ui.compose.ComposeAsk
import java.util.UUID
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Was die App dem Nutzer auf dem Weg einer Mail sagt und fragt. */
class OutgoingTest : ScreenFixture() {
    private val sending by lazy { FakeSending(server) { System.currentTimeMillis() } }
    private val dao get() = app.database.drafts()
    private val tomorrow = System.currentTimeMillis() + 86_400_000

    private val identities = listOf(WireIdentity("i", "Alex", "alex@post.example", "K", default = true), WireIdentity("w", "Alex Werk", "alex@werk.example", "W"))

    override fun fill() {
        server.accounts = listOf("K", "W")
        server.folder("INBOX")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient", date = System.currentTimeMillis() - 3_600_000))
        sending.undoMs = 60_000
        runBlocking { app.database.accounts().putDocument(ServerDocumentEntity(Drafts.IDENTITIES, ServerJson.encodeToString(ListSerializer(WireIdentity.serializer()), identities), 0)) }
    }

    private fun all(): List<DraftEntity> = runBlocking { dao.all() }
    private fun said() = app.messages.current.value?.text.orEmpty()
    private fun offline() {
        sending.lose = { _, _ -> true }
    }

    private fun written(subject: String, at: Long? = null): Long = runBlocking {
        app.drafts.blank("K", Prefill(to = "kim@post.example", subject = subject, text = "Hallo")).also { dao.queue(it, UUID.randomUUID().toString(), at, System.currentTimeMillis()) }
    }

    private fun handedOver(subject: String, at: Long? = null): Long = written(subject, at).also { runBlocking { app.mailSender.drain() } }

    private fun openPage(page: String) {
        awaitText("Reise nach Trient")
        app.push.open(OpenRequest(null, null, null, null, page))
    }

    // W1

    @Test
    fun `Allen antworten ohne Kopfdaten fragt, statt nur dem Absender zu schreiben`() {
        val mail = runBlocking { app.database.mails().byMessageId("K", "m1").first().id }
        server.mailServerDown = true
        launch()
        awaitText("Reise nach Trient")
        app.outgoing.reply(mail, all = true)
        await { app.outgoing.asking.value == ComposeAsk.UnknownOthers(mail) }
        awaitText("Wem sie noch ging, fehlt hier")
        picture("allen-antworten-unbekannt")
        assertTrue(all().isEmpty())
        tap("Nur dem Absender antworten")
        await { all().size == 1 }
        assertEquals("reply" to "", all().single().let { it.mode to it.recipientsCc })
        assertTrue(said(), "Prüfe den Empfänger" in said())
    }

    @Test
    fun `Mit Verbindung lädt Allen antworten die Empfänger vorher`() {
        val mail = runBlocking { app.database.mails().byMessageId("K", "m1").first().id }
        app.outgoing.reply(mail, all = true)
        await { all().size == 1 }
        assertNull(app.outgoing.asking.value)
        assertEquals("replyAll", all().single().mode)
    }

    // W3

    @Test
    fun `Nicht senden meldet erst Vollzug, wenn der Server sie hergegeben hat`() {
        val id = handedOver("Morgen früh", tomorrow)
        offline()
        launch()
        openPage(OpenRequest.SCHEDULED)
        awaitText("Morgen früh")
        app.outgoing.keepAsDraft(id)
        awaitText("Bis der Server antwortet, kann sie noch hinausgehen")
        assertFalse(said(), "Wird nicht gesendet" in said())
        awaitText("Bis dahin kann sie noch hinausgehen")
        assertTrue("Sie steht noch unter Geplant", isShown("Morgen früh"))
        assertEquals("accepted", sending.sends.values.single().state)
        picture("geplant-zurueckholen")
        sending.lose = { _, _ -> false }
        app.scope.launch { app.retryOutbox() }
        awaitText("ist zurück und bleibt als Entwurf")
        assertEquals(DraftState.EDITING, all().single().state)
        awaitText("Nichts geplant")
    }

    // W5

    @Test
    fun `Aufwendig gestaltetes Geplantes fragt, bevor der Server es hergibt`() {
        val html = """<div class="compose-body"><table><tr><td><b>A</b></td><td style="color:red">B</td></tr></table></div>"""
        sending.plannedElsewhere(ServerJson.parseToJsonElement("""{"identityId":"i","to":"kim@post.example","subject":"Tabelle","html":${ServerJson.parseToJsonElement("\"" + html.replace("\"", "\\\"") + "\"")}}""").jsonObject, tomorrow)
        launch()
        openPage(OpenRequest.SCHEDULED)
        awaitText("Tabelle")
        tap("Tabelle")
        awaitText("Diese Mail ist aufwendig gestaltet")
        picture("geplant-formatierung")
        assertEquals("Noch hat sie der Server", "accepted", sending.sends.values.single().state)
        tap("Abbrechen")
        assertTrue(all().isEmpty())
        // „Nicht senden“ lässt sie, wie sie ist. Gefragt wird beim Bearbeiten.
        tap("Mehr zu Tabelle")
        tapOnTop("Nicht senden")
        await { all().size == 1 }
        assertTrue(all().single().bodyHtml, "<table" in all().single().bodyHtml)
        await { said().startsWith("Wird nicht gesendet") }
        Thread.sleep(300)
        assertTrue("Dabei bleibt es: ${said()}", said().startsWith("Wird nicht gesendet"))
        tap("Öffnen")
        awaitText("Dieser Entwurf ist aufwendig gestaltet")
        assertTrue("<table" in all().single().bodyHtml)
        tap("Als einfachen Text öffnen")
        await { "<table" !in all().single().bodyHtml }
        assertTrue("A" in all().single().bodyHtml && "B" in all().single().bodyHtml)
    }

    // W6

    @Test
    fun `Entwürfe und Ausgang eines entfernten Kontos bleiben erreichbar und gehen von einem anderen hinaus`() {
        val id = runBlocking {
            app.drafts.blank("W", Prefill(to = "kim@post.example", subject = "Aus dem Werk", text = "Hallo")).also { dao.adopt(it, "W", "Drafts", "77") }
        }
        assertEquals("W", all().single().accountId)
        server.accounts = listOf("K")
        runBlocking {
            ChangeApplier(app.database).deleteAccount("W")
            app.sync.syncAll()
        }
        launch()
        awaitText("Reise nach Trient")
        openDrafts()
        awaitText("Sein Konto gibt es hier nicht mehr")
        picture("entwurf-ohne-konto")
        tap("Aus dem Werk")
        awaitText("Absender wählen")
        tap("Senden")
        awaitText("Wähle zuerst einen Absender")
        tap("Absender wählen")
        tapOnTop("alex@post.example")
        await { all().single().accountId == "K" }
        tap("Senden")
        await { sending.sends.isNotEmpty() }
        val body = sending.sends.values.single().body
        assertNull("Die alte Fassung ging mit ihrem Konto", body["previousUid"])
        assertEquals("\"i\"", body["identityId"].toString())
        assertEquals(id, all().single().id)
    }

    private fun openDrafts() {
        tap("Ordner")
        awaitText("Entwürfe")
        tap("Entwürfe")
    }

    // K4, K5

    @Test
    fun `Zeit ändern sagt, wenn die Mail gerade unterwegs ist`() {
        offline()
        val id = handedOver("Unterwegs", tomorrow)
        assertEquals(DraftState.WAITING to true, all().single().let { it.state to it.handed })
        app.outgoing.newTime(id, tomorrow + 1)
        await { "auf dem Weg zum Server" in said() }
        app.messages.say("")
        app.outgoing.sendNow(all().single(), null)
        await { "auf dem Weg zum Server" in said() }
    }

    @Test
    fun `Mit abgelaufener Sitzung steht nicht Wird gesendet da`() {
        app.sessions.update { it.copy(expired = true) }
        val id = runBlocking { app.drafts.blank("K", Prefill(to = "kim@post.example", subject = "Später")) }
        runBlocking { app.outgoing.send(id, null) }
        assertEquals("Geht raus, sobald du dich wieder angemeldet hast", said())
    }

    /** Eine neue Mail über einer offenen: Zurück führt wieder in die erste, mit allem, was danach noch dazukommt. */
    @Test
    fun `Ein Entwurf hat nur ein Fenster, auch unter einem anderen`() {
        launch()
        awaitText("Reise nach Trient")
        app.outgoing.write(Prefill(subject = "Unten", text = "x"), "K")
        awaitText("Unten")
        val first = all().single().id
        app.outgoing.write(Prefill(subject = "Oben", text = "y"), "K")
        awaitText("Oben")
        app.outgoing.edit(first)
        awaitText("Unten")
        await { app.prefs.heldDrafts == setOf(first) }
    }
}
