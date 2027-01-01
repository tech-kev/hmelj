package com.hmelj.app

import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import com.hmelj.app.data.mail.InviteAnswer
import com.hmelj.app.data.mail.MailAnswers
import com.hmelj.app.data.mail.MailAnswers.Outcome
import com.hmelj.app.data.mail.MailDetails
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.sync.LoadOutcome
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import mockwebserver3.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.robolectric.annotation.Config

/** Auf eine Einladung antworten, das Lesen bestätigen, abbestellen: höchstens einmal und nie von selbst (A02). */
class AnswersTest : ScreenFixture() {
    private val invitation = """{"method":"REQUEST","summary":"Probe","location":"Gemeindehaus","start":{"iso":"2027-03-04T17:00:00Z"},"end":{"iso":"2027-03-04T18:30:00Z"},
        "organizer":{"name":"Renate Oswald","address":"renate@chor.example"},"attendees":[{"address":"a@x.example"},{"address":"b@x.example"}],"calendar":{"can":null}}"""

    /** Was der Server über die Mail weiß, wie `GET /api/message/…` es nennt. */
    private val state = HashMap<String, JsonElement>()
    private val posted = CopyOnWriteArrayList<Pair<String, JsonObject>>()

    /** Wie es der Anfrage ergeht: true, wenn ihre Antwort verloren geht. */
    private var lose = false
    private var carriesOut = true

    /** Auch das Nachsehen klappt nicht. */
    private var blind = false
    private var refuse: MockResponse? = null

    override fun fill() {
        server.folder("INBOX")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Chorprobe", date = System.currentTimeMillis() - 3_600_000))
        server.extra = { request ->
            val parts = request.url.pathSegments
            when {
                parts.getOrNull(1) != "message" -> null
                request.method == "GET" && blind -> FakeServer.HANG_UP
                request.method == "GET" -> FakeServer.json(JsonObject(mapOf<String, JsonElement>("uid" to JsonPrimitive(1), "flags" to JsonArray(emptyList())) + state))
                else -> {
                    val what = parts.drop(4).joinToString("/")
                    val body = request.body?.utf8()?.ifEmpty { null }?.let { ServerJson.parseToJsonElement(it).jsonObject } ?: JsonObject(emptyMap())
                    posted += what to body
                    refuse ?: run {
                        val answer = if (carriesOut) carryOut(what, body) else JsonObject(emptyMap())
                        if (lose) FakeServer.HANG_UP else FakeServer.json(answer)
                    }
                }
            }
        }
    }

    private fun carryOut(what: String, body: JsonObject): JsonObject = when (what) {
        "invitation" -> {
            val answered = JsonObject(mapOf("action" to body.getValue("action"), "at" to JsonPrimitive(System.currentTimeMillis())))
            state["invitation"] = JsonObject(ServerJson.parseToJsonElement(invitation).jsonObject + ("answered" to answered))
            JsonObject(mapOf("ok" to JsonPrimitive(true), "sent" to body.getValue("sendResponse"), "invitation" to state.getValue("invitation"), "filed" to ServerJson.parseToJsonElement("""{"did":"added"}""")))
        }
        "receipt" -> {
            state["flags"] = JsonArray(listOf(JsonPrimitive("\$MDNSent")))
            JsonObject(mapOf("ok" to JsonPrimitive(true)))
        }
        else -> {
            val left = JsonObject(mapOf("method" to JsonPrimitive("post"), "at" to JsonPrimitive(System.currentTimeMillis())))
            state["unsubscribed"] = left
            JsonObject(left + ("ok" to JsonPrimitive(true)))
        }
    }

    /** Die Mail liegt samt dem, was sie will, auf dem Handy. */
    private fun mail(details: String): Long = runBlocking {
        val id = app.database.mails().byMessageId("K", "m1").single().id
        assertEquals(LoadOutcome.DONE, app.content.loadNow(id))
        val known = ServerJson.parseToJsonElement(app.database.mails().body(id)!!.details).jsonObject
        val more = ServerJson.parseToJsonElement(details).jsonObject
        state += "invitation" to (more["invitation"] ?: JsonNull)
        app.database.mails().setDetails(id, JsonObject(known + more).toString())
        id
    }

    private fun details(id: Long) = runBlocking { MailDetails.parse(app.database.mails().body(id)!!.details) }

    @Test
    fun `Zusagen geht einmal hinaus, auch bei zweimal Tippen`() = runBlocking {
        val id = mail("""{"invitation":$invitation}""")
        val results = List(2) { app.scope.async { app.answers.invitation(id, InviteAnswer.ACCEPT) } }.awaitAll()
        assertEquals(listOf(Outcome.DONE, Outcome.DONE), results.map { it.outcome })
        assertEquals("invitation" to """{"action":"accept","comment":"","sendResponse":true}""", posted.single().let { it.first to it.second.toString() })
        assertEquals("accept", details(id).invited!!.answered!!.action)
        assertNull(details(id).pending)
        // Umentscheiden ist etwas anderes.
        app.answers.invitation(id, InviteAnswer.DECLINE)
        assertEquals(2, posted.size)
    }

    @Test
    fun `Reißt die Verbindung danach ab, sieht die App nach und sendet nicht noch einmal`() = runBlocking {
        lose = true
        val id = mail("""{"invitation":$invitation}""")
        assertEquals(Outcome.DONE, app.answers.invitation(id, InviteAnswer.TENTATIVE).outcome)
        assertEquals(1, posted.size)
        assertEquals("tentative", details(id).invited!!.answered!!.action)
    }

    @Test
    fun `Weiß der Server noch nichts davon, bleibt es offen und klärt sich beim nächsten Nachsehen`() = runBlocking {
        lose = true
        carriesOut = false
        val id = mail("""{"headers":{"dispositionNotificationTo":"nora@post.example"}}""")
        assertEquals(Outcome.UNCLEAR, app.answers.receipt(id).outcome)
        assertEquals(MailAnswers.RECEIPT, details(id).pending!!.kind)
        assertEquals("Auch auf Antippen nicht", Outcome.UNCLEAR, app.answers.receipt(id).outcome)
        assertNotNull("Der Server kann noch daran arbeiten", details(id).pending)
        // Er war nur langsam.
        carryOut("receipt", JsonObject(emptyMap()))
        app.answers.refresh(id)
        assertTrue(details(id).receiptSent)
        assertNull(details(id).pending)
        assertEquals("Nie von selbst noch einmal", 1, posted.size)
    }

    @Test
    fun `Ohne Sitzung oder bei einer Ablehnung geht nichts hinaus, und es steht nichts Falsches da`() = runBlocking {
        val id = mail("""{"headers":{"listUnsubscribe":{"method":"post","label":"chor.example","http":"https://chor.example/weg"}}}""")
        refuse = FakeServer.json(ServerJson.parseToJsonElement("""{"error":"x"}"""), 502)
        assertEquals(Outcome.REFUSED, app.answers.unsubscribe(id).outcome)
        assertNull(details(id).pending)
        assertTrue(details(id).newsletter)
        refuse = null
        app.sessions.update { it.copy(expired = true) }
        assertEquals(Outcome.NEEDS_CONNECTION, app.answers.unsubscribe(id).outcome)
        assertEquals(1, posted.size)
    }

    @Test
    fun `Kam das Abbestellen trotz Abriss an, geht es auch viel später kein zweites Mal hinaus`() = runBlocking {
        val id = mail("""{"headers":{"listUnsubscribe":{"method":"post","label":"chor.example","http":"https://chor.example/weg"}}}""")
        var passed = 0L
        val answers = MailAnswers(app.database, app.link::client, { }, now = { System.currentTimeMillis() + passed })
        lose = true
        blind = true
        assertEquals(Outcome.UNCLEAR, answers.unsubscribe(id).outcome)
        passed = 45_000
        assertEquals("Ohne nachzusehen kein zweiter Versuch", Outcome.UNCLEAR, answers.unsubscribe(id).outcome)
        blind = false
        lose = false
        assertEquals(Outcome.DONE, answers.unsubscribe(id).outcome)
        // Der Dialog stand noch offen, während die App schon nachgesehen hatte.
        passed = 3_600_000
        assertEquals(Outcome.DONE, answers.unsubscribe(id).outcome)
        assertEquals(1, posted.size)
        // Nur wer es ausdrücklich will.
        assertEquals(Outcome.DONE, answers.unsubscribe(id, again = true).outcome)
        assertEquals(2, posted.size)
    }

    @Test
    fun `Auch eine Zusage, die trotz Abriss ankam, geht kein zweites Mal hinaus`() = runBlocking {
        val id = mail("""{"invitation":$invitation}""")
        var passed = 0L
        val answers = MailAnswers(app.database, app.link::client, { }, now = { System.currentTimeMillis() + passed })
        lose = true
        blind = true
        assertEquals(Outcome.UNCLEAR, answers.invitation(id, InviteAnswer.ACCEPT).outcome)
        passed = 45_000
        blind = false
        lose = false
        assertEquals(Outcome.DONE, answers.invitation(id, InviteAnswer.ACCEPT).outcome)
        assertEquals(1, posted.size)
        // Umentscheiden geht hinaus.
        assertEquals(Outcome.DONE, answers.invitation(id, InviteAnswer.DECLINE).outcome)
        assertEquals(2, posted.size)
    }

    // Auf dem Bildschirm

    private fun open() {
        launch()
        awaitText("Chorprobe")
        compose.onAllNodes(hasContentDescription("Chorprobe", substring = true)).onFirst().performClick()
    }

    // Breiter kommt Robolectric bei Dialogen mit Textfeld nicht zur Ruhe, auch mit einem nackten AlertDialog.
    @Config(qualifiers = "de-w320dp-h891dp-420dpi")
    @Test
    fun `Eine Einladung zeigt Zeit und Ort und antwortet auf Antippen`() {
        mail("""{"invitation":$invitation}""")
        open()
        awaitText("Gemeindehaus")
        awaitText("Eingeladen von Renate Oswald, 2 Personen")
        picture("einladung")
        assertTrue("Ansehen sagt niemandem etwas", posted.isEmpty())
        tap("Zusagen")
        awaitText("Zugesagt. In den Kalender eingetragen.")
        assertEquals("accept", (posted.single().second["action"] as JsonPrimitive).content)
        tap("Mit Nachricht oder ohne Bescheid")
        awaitText("Einladung beantworten")
        picture("einladung-nachricht")
        tapOnTop("Absagen")
        tapOnTop("Renate Oswald Bescheid geben")
        tapOnTop("Eintragen")
        awaitText("ohne Bescheid an den Veranstalter")
        assertEquals("""{"action":"decline","comment":"","sendResponse":false}""", posted.last().second.toString())
    }

    @Test
    fun `Die Lesebestätigung geht erst auf Antippen hinaus, das Abbestellen erst nach einer Rückfrage`() {
        mail("""{"headers":{"dispositionNotificationTo":"nora@post.example","listUnsubscribe":{"method":"mail","label":"chor.example"}}}""")
        open()
        awaitText("Der Absender möchte eine Lesebestätigung")
        awaitText("Newsletter")
        picture("absenderwuensche")
        repeat(20) { later() }
        assertTrue("Öffnen verrät nichts", posted.isEmpty())
        tap("Senden")
        awaitText("Lesebestätigung gesendet")
        awaitGone("Der Absender möchte eine Lesebestätigung")
        tap("Abbestellen")
        awaitText("hmelj schickt eine Abmeldung an chor.example.")
        picture("abbestellen")
        assertEquals(1, posted.size)
        tapOnTop("Abbestellen")
        awaitText("Abmeldung an chor.example gesendet")
        assertEquals(listOf("receipt", "unsubscribe"), posted.map { it.first })
        awaitGone("Newsletter")
        assertFalse(isShown("möchte eine Lesebestätigung"))
    }
}
