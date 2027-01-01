package com.hmelj.app

import com.hmelj.app.FakeSending.Companion.text
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.ui.compose.ComposeViewModel
import com.hmelj.app.ui.editor.RichHtml
import kotlin.random.Random
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Mehrere offene Mails übereinander, mit dem echten Editormodell und dem echten Ausgang. */
class EditorsTest : ScreenFixture() {
    private val sending by lazy { FakeSending(server) { System.currentTimeMillis() } }
    private val dao get() = app.database.drafts()

    override fun fill() {
        server.folder("INBOX")
        server.folder("Trash", specialUse = "\\Trash")
        sending.undoMs = 0
        runBlocking {
            app.database.accounts().putDocument(ServerDocumentEntity(Drafts.IDENTITIES, ServerJson.encodeToString(ListSerializer(WireIdentity.serializer()), listOf(WireIdentity("i", "Alex", "alex@post.example", "K", default = true))), 0))
        }
    }

    /** Ein Fenster, wie `ComposeScreen` es führt. */
    private inner class Window(val id: Long) {
        val model = ComposeViewModel(app).also { it.open(id) }
        var body = ""

        init {
            settleUntil { model.loaded != null || model.gone }
            assertTrue("Der Entwurf ist noch da", !model.gone)
            body = model.loaded!!.bodyHtml
            model.bind { RichHtml.read(body) }
        }

        fun type(text: String) {
            body = "<div>$text</div>"
            model.textChanged()
        }
    }

    private fun close(window: Window) {
        window.model.close()
        settleUntil { window.id !in app.prefs.heldDrafts }
    }

    private fun settleUntil(what: () -> Boolean) {
        val end = System.currentTimeMillis() + WAIT
        while (!what()) {
            check(System.currentTimeMillis() < end) { "Dauert zu lange" }
            later()
            Thread.sleep(5)
        }
    }

    /** Wartet hier, ohne dass der Hauptfaden stehen bleibt. */
    private fun run(block: suspend () -> Unit) = runBlocking {
        val work = app.scope.async { block() }
        settleUntil { work.isCompleted }
        work.await()
    }

    private fun opened(start: () -> Unit): Long {
        start()
        settleUntil { app.outgoing.toOpen.value != null }
        return app.outgoing.toOpen.value!!.also(app.outgoing::opened)
    }

    /** Ein Durchgang, in dem jede Wartezeit vorbei ist, samt Abgleich. */
    private fun pass() = run {
        dao.retryNow()
        sending.tick()
        app.mailSender.drain()
        app.sync.syncAll()
    }

    @Test
    fun `Unter einer geteilten Mail bleibt die erste liegen und verliert nichts, was danach kommt`() {
        val first = Window(opened { app.outgoing.write("K") })
        first.type("Der Anfang")
        first.model.pause()
        // Die Galerie teilt ein Foto, oder jemand tippt auf einen mailto-Link.
        val second = Window(opened { app.outgoing.write(Prefill(to = "kim@post.example")) })
        repeat(4) { pass() }
        assertEquals("Inzwischen auch am Server", 1, sending.drafts.size)
        second.model.close()
        first.model.resume()
        first.type("Der Anfang und der lange neue Rest")
        settleUntil { runBlocking { dao.byId(first.id) }?.bodyHtml == "<div>Der Anfang und der lange neue Rest</div>" }
        first.model.close()
        settleUntil { first.id !in app.prefs.heldDrafts }
        repeat(4) { pass() }
        assertTrue(sending.drafts.values.map { it.body.text("html") }.toString(), sending.drafts.values.single { it.body.text("to").isEmpty() }.body.text("html").contains("der lange neue Rest"))
        assertNull("Ohne Fenster genügt die Fassung vom Server", runBlocking { dao.byId(first.id) })
    }

    @Test
    fun `Fehlt die Zeile doch einmal, entsteht sie neu`() {
        val window = Window(opened { app.outgoing.write("K") })
        runBlocking { dao.delete(window.id) }
        window.type("Trotzdem da")
        settleUntil { runBlocking { dao.byId(window.id) }?.bodyHtml == "<div>Trotzdem da</div>" }
    }

    @Test
    fun `Geschlossen, während der Anhang noch kopiert, bleibt die Mail mit ihm`() {
        val window = Window(opened { app.outgoing.write("K") })
        val photo = app.draftFiles.scratch("foto").apply { writeBytes(ByteArray(8_000_000)) }
        window.model.attachPhoto(photo)
        window.model.close()
        settleUntil { window.id !in app.prefs.heldDrafts }
        assertEquals(1, runBlocking { dao.attachments(window.id) }.size)
        // Ist der Entwurf wirklich weg, verschwindet nur die Kopie, und niemand nennt das Handy voll.
        run {
            val taken = app.draftFiles.store("x".byteInputStream(), "x.txt", "text/plain") as DraftFiles.Outcome.Done
            app.outgoing.add(-5, taken.file)
            assertTrue(!java.io.File(taken.file.path).exists())
        }
    }

    /**
     * Schreiben, Teilen und `mailto:` über offenen Mails, zurück, Durchgänge, Senden und das Ende
     * des Prozesses in zufälliger Folge. Danach gibt es jeden Text genau einmal, in seiner letzten Fassung.
     */
    @Test
    fun `Was auch übereinander offen ist, jeder Text bleibt in seiner letzten Fassung`() {
        repeat(ROUNDS) { round ->
            val random = Random(round)
            val stack = ArrayList<Window>()
            val names = HashMap<Long, String>()
            val last = HashMap<String, Int>()
            val trace = ArrayList<String>()
            fun type(window: Window) {
                val name = names.getOrPut(window.id) { "T$round-${names.size}".also { last[it] = 0 } }
                last[name] = last.getValue(name) + 1
                window.type("$name Fassung ${last[name]}.")
                trace += "$name schreibt ${last[name]}"
            }
            fun show(id: Long) {
                // Wie HmeljApp: Steht ihr Fenster schon da, schließen sich die darüber.
                val at = stack.indexOfFirst { it.id == id }
                if (at < 0) {
                    stack.lastOrNull()?.model?.pause()
                    stack += Window(id)
                } else if (at < stack.lastIndex) {
                    while (stack.size > at + 1) close(stack.removeAt(stack.lastIndex))
                    stack.last().model.resume()
                }
            }
            repeat(25) {
                when (random.nextInt(10)) {
                    0, 1, 2 -> stack.lastOrNull()?.let(::type)
                    3 -> if (stack.size < 4) show(opened { app.outgoing.write(Prefill(to = "kim@post.example")) }).also { trace += "mailto"; type(stack.last()) }
                    4 -> if (stack.size < 4) show(opened { app.outgoing.write(null) }).also { trace += "neu" }
                    5 -> stack.removeLastOrNull()?.let { trace += "zurück ${names[it.id]}"; close(it); stack.lastOrNull()?.model?.resume() }
                    6 -> if (stack.isNotEmpty()) {
                        trace += "Prozessende"
                        // Android hält die App vorher an. Danach stellt es die Fenster wieder her.
                        stack.last().model.pause()
                        val ids = stack.map { it.id }
                        settleUntil { ids.last() !in app.drafts.open }
                        app.drafts.open.clear()
                        stack.clear()
                        for (id in ids) { stack += Window(id); if (id != ids.last()) stack.last().model.pause() }
                    }
                    7 -> runBlocking { dao.all() }.filter { it.state == DraftState.EDITING && it.id in names }.randomOrNull(random)?.let { draft -> trace += "öffnet ${names[draft.id]}"; show(opened { app.outgoing.edit(draft.id) }) }
                    else -> { trace += "Durchgang"; repeat(1 + random.nextInt(3)) { pass() } }
                }
            }
            while (stack.isNotEmpty()) close(stack.removeAt(stack.lastIndex))
            assertEquals("Kein Fenster hält mehr etwas fest", emptySet<Long>(), app.prefs.heldDrafts)
            repeat(4) { pass() }
            val there = sending.drafts.values.map { it.body.text("html") }
            val here = runBlocking { dao.all() }.filter { it.serverUid == null }.map { it.bodyHtml }
            for ((name, version) in last) {
                val found = (there + here).filter { "$name Fassung" in it }
                val hint = "Runde $round, $name: $found\n${trace.joinToString("\n")}"
                assertEquals(hint, 1, found.size)
                assertTrue(hint, "$name Fassung $version." in found.single())
            }
        }
    }

    private companion object {
        val ROUNDS = (System.getenv("HMELJ_ROUNDS")?.toIntOrNull() ?: 15).coerceAtMost(200)
    }
}
