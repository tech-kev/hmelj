package com.hmelj.app

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.session.DownloadChoice
import com.hmelj.app.push.OpenRequest
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.robolectric.annotation.Config

/**
 * Große Schrift, TalkBack, Drehen und Beenden durch das System (A07), auf jeder Seite der App:
 * Was sich antippen lässt, hat einen Namen und ist groß genug, und nach einem Neuaufbau steht
 * dieselbe Seite wieder da.
 */
class EverySizeTest : ScreenFixture() {
    override fun fill() {
        server.folder("INBOX")
        server.folder("Drafts", specialUse = "\\Drafts")
        server.folder("Trash", specialUse = "\\Trash")
        server.folder("Archive", specialUse = "\\Archive")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient mit einer ziemlich langen Betreffzeile, die auf keinem Handy in eine Zeile passt", date = System.currentTimeMillis() - 3_600_000, seen = false))
        server.put(FakeServer.Row("INBOX", 2, "m2", "Kurz", date = System.currentTimeMillis() - 7_200_000))
    }

    private val problems = ArrayList<String>()

    private val tappable = SemanticsMatcher("antippbar") { SemanticsActions.OnClick in it.config || SemanticsActions.SetText in it.config }

    private fun nameOf(node: SemanticsNode): String {
        fun own(one: SemanticsNode) = one.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty().joinToString(" ") + one.config.getOrNull(SemanticsProperties.Text).orEmpty().joinToString(" ") +
            one.config.getOrNull(SemanticsProperties.EditableText)?.text.orEmpty()
        return own(node).trim()
    }

    /** Prüft, was gerade zu sehen ist, und baut die Seite danach neu auf, so wie beim Drehen und nach dem Beenden. */
    private fun visit(page: String, landmark: String) {
        awaitText(landmark)
        later()
        look(page)
        picture("a07-$page-${app.resources.configuration.fontScale}")
        scenario!!.recreate()
        repeat(3) { later() }
        awaitText(landmark)
    }

    private fun look(page: String) {
        val density = app.resources.displayMetrics.density
        for (node in compose.onAllNodes(tappable).fetchSemanticsNodes()) {
            val name = nameOf(node)
            val size = node.touchBoundsInRoot
            if (name.isEmpty()) problems += "$page: ohne Namen bei ${node.boundsInRoot}"
            // Angeschnittene am Rand einer rollenden Liste sind nicht wirklich so klein.
            if (node.boundsInRoot.height >= node.size.height && node.boundsInRoot.width >= node.size.width && (size.height < 47.5f * density || size.width < 47.5f * density)) {
                problems += "$page: „$name“ nur ${(size.width / density).toInt()} x ${(size.height / density).toInt()} dp"
            }
        }
    }

    private fun scrollTap(text: String) {
        awaitText(text)
        runCatching { node(text).performScrollTo() }
        tap(text)
    }

    private fun back() {
        scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }
        later()
    }

    private fun walk() {
        app.prefs.setDownload(DownloadChoice.LATER)
        launch()
        visit("liste", "Reise nach Trient")
        compose.onAllNodes(hasContentDescription("Reise nach Trient", substring = true)).onFirst().performClick()
        visit("mail", "Antworten")
        back()
        awaitText("Posteingang")
        tap("In K suchen")
        await { compose.onAllNodes(hasSetTextAction()).fetchSemanticsNodes().isNotEmpty() }
        visit("suche", "Ungelesen")
        back()
        awaitText("Posteingang")
        app.outgoing.write(Prefill(to = "kim@post.example", subject = "Hallo", text = "Ein paar Worte"))
        visit("schreiben", "Hallo")
        awaitBody("Ein paar Worte")
        assertEquals(1, runBlocking { app.database.drafts().all() }.size)
        for ((request, title) in listOf(OpenRequest.SCHEDULED to "Geplant", OpenRequest.FOLLOW_UPS to "Nachfassen")) {
            app.push.open(OpenRequest(null, null, null, null, request))
            visit(title.lowercase(), title)
        }
        back()
        awaitText("Posteingang")
        // „Als Entwurf gesichert“ läge sonst im Querformat über den Zeilen.
        app.messages.current.value?.let(app.messages::dismiss)
        tap("Ordner")
        awaitText("Einstellungen")
        look("ordner")
        scrollTap("Einstellungen")
        visit("einstellungen", "In der App")
        for ((line, landmark) in listOf(
            "Darstellung" to "Farbschema", "Wischgesten" to "Von rechts nach links", "Lesen" to "Textgröße in Mails", "Schreiben" to "Öffnet im Browser",
            "Benachrichtigungen" to "Konten", "Offline und Speicher" to "Je Konto", "App-Sperre" to "hmelj sperren",
        )) {
            scrollTap(line)
            visit("einstellung-" + line.lowercase().replace(' ', '-'), landmark)
            back()
            awaitText("In der App")
        }
        assertTrue(problems.distinct().joinToString("\n", "\n"), problems.isEmpty())
    }

    @Test
    fun `Jede Seite in normaler Größe`() = walk()

    @Test
    @Config(fontScale = 2f)
    fun `Jede Seite mit doppelter Schrift`() = walk()

    @Test
    @Config(qualifiers = "de-w891dp-h411dp-land-420dpi", fontScale = 1.3f)
    fun `Jede Seite quer mit großer Schrift`() = walk()
}
