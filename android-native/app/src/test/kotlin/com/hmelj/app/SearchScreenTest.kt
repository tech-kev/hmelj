package com.hmelj.app

import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.room.useWriterConnection
import com.hmelj.app.data.net.ServerJson
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.robolectric.annotation.Config

class SearchScreenTest : ScreenFixture() {
    private var kept = ServerJson.parseToJsonElement("""[{"id":"1","name":"Offene Miete","query":"miete","accountId":null,"folder":null,"unreadOnly":false,"flaggedOnly":false,"spaeter":7}]""").jsonArray
    private val asked = CopyOnWriteArrayList<String>()

    /** Antwortet der Suche auf dem Server. */
    private var found: () -> MockResponse = { FakeServer.json(ServerJson.parseToJsonElement("""{"messages":[],"total":0}""")) }

    override fun fill() {
        server.folder("INBOX")
        server.folder("Projekte")
        server.folder("Trash", specialUse = "\\Trash")
        val now = System.currentTimeMillis()
        server.put(FakeServer.Row("INBOX", 1, "m1", "Miete Januar", seen = false, date = now - 3_600_000))
        server.put(FakeServer.Row("INBOX", 2, "m2", "Reise nach Trient", date = now - 7_200_000))
        server.put(FakeServer.Row("Projekte", 3, "m3", "Miete Werkstatt", seen = false, date = now - 90 * 86_400_000L))
        server.put(FakeServer.Row("Trash", 4, "m4", "Miete alt", date = now - 100 * 86_400_000L))
        server.extra = { request ->
            val path = request.url.encodedPath
            when {
                path == "/api/saved-searches" -> {
                    if (request.method == "PUT") kept = ServerJson.parseToJsonElement(request.body!!.utf8()).jsonArray
                    FakeServer.json(kept)
                }
                request.url.queryParameter("q") != null -> found().also { asked += request.url.queryParameter("q")!! }
                else -> null
            }
        }
    }

    private fun openSearch() {
        launch()
        awaitText("Reise nach Trient")
        tap("In K suchen")
        await { compose.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isNotEmpty() }
    }

    private fun type(text: String) {
        compose.onNodeWithContentDescription("In K suchen").performTextReplacement(text)
        later()
    }

    @Test
    fun `Ein eingefügtes Buch und kaputte Zeichen beenden die App nicht`() {
        openSearch()
        for (text in listOf((1..1_100).joinToString(" ") { "wort$it" }, (1..60).joinToString(" ") { "w$it" }, "in:x ".repeat(190), "-from:a ".repeat(120), "a".repeat(500_000))) {
            type(text)
            awaitText("Die Suche ist zu lang")
            awaitText("Höchstens 50 Begriffe und 1.000 Zeichen.")
            assertFalse(isShown("Merken"))
        }
        picture("suche-zu-lang")
        type("miete")
        awaitText("2 Treffer auf dem Handy")
        // Gerade noch erlaubt, auch ausgeschlossen und mit Feldern.
        for (text in listOf((1..50).joinToString(" ") { "subject:w$it" }, (1..50).joinToString(" ") { "-from:w$it" }, "a".repeat(1_000), "\"" + "b ".repeat(499) + "\"")) {
            type(text)
            await { !isShown("Sucht …") && (isShown("Nichts gefunden") || isShown("Treffer auf dem Handy")) }
        }
        // Ein halbes Emoji, wie es beim Löschen entstehen kann.
        type("miete \uD83D")
        await { !isShown("Sucht …") && !isShown("2 Treffer auf dem Handy") }
        later()
        type("miete")
        awaitText("2 Treffer auf dem Handy")
    }

    @Test
    fun `Scheitert die Datenbank an einer Suche, steht das da, und danach geht es weiter`() {
        openSearch()
        runBlocking { app.database.useWriterConnection { it.usePrepared("ALTER TABLE mail_head_fts RENAME TO weg") { row -> row.step() } } }
        type("miete")
        awaitText("Die Suche hat nicht geklappt")
        runBlocking { app.database.useWriterConnection { it.usePrepared("ALTER TABLE weg RENAME TO mail_head_fts") { row -> row.step() } } }
        repeat(120) { later() }
        awaitText("2 Treffer auf dem Handy")
    }

    @Test
    fun `Gemerkte Suchen stehen oben, mit Ungelesenen, und meinen den Posteingang`() {
        openSearch()
        awaitText("Offene Miete")
        // Ungelesen sind zwei, im Posteingang liegt nur eine.
        awaitText("1 ungelesen")
        picture("suche-start")
        tap("Offene Miete")
        awaitText("1 Treffer auf dem Handy")
        awaitText("Miete Januar")
        assertFalse(isShown("Miete Werkstatt"))
    }

    // Breiter kommt Robolectric bei Dialogen mit Textfeld nicht zur Ruhe, auch mit einem nackten AlertDialog.
    @Config(qualifiers = "de-w320dp-h891dp-420dpi")
    @Test
    fun `Eine Suche merken, umbenennen und entfernen`() {
        openSearch()
        type("miete")
        awaitText("2 Treffer auf dem Handy")
        tap("Mit Anhang")
        awaitText("Nichts gefunden")
        picture("suche-nichts")
        tap("Mit Anhang")
        awaitText("2 Treffer auf dem Handy")
        tap("Merken")
        awaitText("Suche merken")
        awaitText("miete in:all in K")
        picture("suche-merken")
        compose.onAllNodes(hasSetTextAction()).onLast().performTextReplacement("Alles zur Miete")
        tapOnTop("Merken")
        await { kept.size == 2 }
        val new = kept[1].jsonObject
        assertEquals("Alles zur Miete", new["name"]!!.jsonPrimitive.content)
        assertEquals("miete in:all", new["query"]!!.jsonPrimitive.content)
        assertEquals("K", new["accountId"]!!.jsonPrimitive.content)
        // Was die App nicht kennt, bleibt stehen.
        assertEquals("7", kept[0].jsonObject["spaeter"]!!.jsonPrimitive.content)

        tap("Leeren")
        tap("Umbenennen oder entfernen: Alles zur Miete")
        tap("Umbenennen")
        awaitText("Suche umbenennen")
        compose.onAllNodes(hasSetTextAction()).onLast().performTextReplacement("Miete")
        tapOnTop("Umbenennen")
        await { kept[1].jsonObject["name"]!!.jsonPrimitive.content == "Miete" }
        tap("Umbenennen oder entfernen: Miete")
        tap("Entfernen")
        await { kept.size == 1 }
        awaitGone("miete in:all")
    }

    @Test
    fun `Von und Zeitraum schreiben in den Suchtext`() {
        openSearch()
        type("miete")
        awaitText("2 Treffer auf dem Handy")
        tap("Zeitraum")
        tap("Letzte 30 Tage")
        awaitText("1 Treffer auf dem Handy")
        assertTrue(isShown("miete newer_than:30d"))
        picture("suche-zeitraum")
        tap("Letzte 30 Tage")
        tap("Egal wann")
        awaitText("2 Treffer auf dem Handy")
        tap("Von")
        awaitText("Von wem?")
        compose.onAllNodes(hasSetTextAction()).onLast().performTextInput("paul")
        picture("suche-von")
        tap("„paul“")
        awaitText("Nichts gefunden")
        assertTrue(isShown("Von paul"))
        tap("Leeren")
        type("miete in:gartenbau")
        awaitText("Kein Ordner heißt „gartenbau“")
        type("miete")
        awaitText("2 Treffer auf dem Handy")
        node("Ordner").performScrollTo()
        tap("Ordner")
        tap("Auch Papierkorb und Spam")
        awaitText("3 Treffer auf dem Handy")
    }

    @Test
    fun `Auf dem Server weitersuchen zeigt nur, was neu ist`() {
        found = {
            FakeServer.json(ServerJson.parseToJsonElement("""{"total":3,"notAnswered":["Archiv"],"messages":[{"uid":1,"folder":"INBOX","account":{"id":"K"}},{"uid":2,"folder":"INBOX","account":{"id":"K"}},{"uid":99,"folder":"INBOX","account":{"id":"K"}}]}"""))
        }
        openSearch()
        type("miete")
        awaitText("2 Treffer auf dem Handy")
        awaitText("Auf dem Server weitersuchen")
        picture("suche-treffer")
        tap("Auf dem Server weitersuchen")
        awaitText("1 weitere auf dem Server")
        awaitText("Reise nach Trient")
        awaitText("Nicht durchsucht: Archiv")
        awaitText("1 weiteren Treffer hat die App noch nicht")
        picture("suche-server")
        assertEquals("miete in:all", asked.single())
        // Eine andere Frage, und die Antwort von eben gilt nicht mehr.
        type("miete januar")
        awaitGone("Reise nach Trient")
        found = { MockResponse.Builder().code(502).body("kaputt").build() }
        tap("Auf dem Server weitersuchen")
        awaitText("Der Server ist nicht erreichbar")
    }
}
