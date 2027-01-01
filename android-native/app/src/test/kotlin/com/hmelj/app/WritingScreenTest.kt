package com.hmelj.app

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.database.Cursor
import android.graphics.Bitmap
import android.net.Uri
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.view.View
import android.view.ViewGroup
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.AndroidUiDispatcher
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ActivityScenario
import androidx.work.Configuration
import androidx.work.WorkManager
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.compose.WireSignature
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.session.Session
import com.hmelj.app.push.OpenRequest
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.ui.editor.RichEditText
import java.io.File
import java.time.Duration
import kotlin.coroutines.ContinuationInterceptor
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Die ganze App mit ihrer echten Oberfläche, gegen den nachgestellten Server. Bilder landen unter build/ansichten. */
@RunWith(RobolectricTestRunner::class)
@Config(application = HmeljApplication::class, qualifiers = "de-w411dp-h891dp-420dpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class WritingScreenTest {
    @get:Rule
    val compose = createEmptyComposeRule()

    private val app get() = ApplicationProvider.getApplicationContext<HmeljApplication>()
    private val server = FakeServer()
    private val sending = FakeSending(server) { System.currentTimeMillis() }
    private val dao get() = app.database.drafts()
    private var scenario: ActivityScenario<MainActivity>? = null

    @Before
    fun setUp() = runBlocking {
        unblockFrames()
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().build())
        server.folder("INBOX")
        server.folder("Sent", specialUse = "\\Sent")
        server.folder("Trash", specialUse = "\\Trash")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient", date = System.currentTimeMillis() - 3_600_000))
        server.settings = """{"undoSendSeconds":10}"""
        server.web.start()
        app.sessions.save(Session(server.web.url("/").toString(), "kevin", emptyList()))
        val identity = WireIdentity("i", "Alex Beispiel", "alex@post.example", "K", default = true, signatures = listOf(WireSignature("s", "Kurz", "Viele Grüße<br>Alex")))
        app.database.accounts().putDocument(ServerDocumentEntity(Drafts.IDENTITIES, ServerJson.encodeToString(ListSerializer(WireIdentity.serializer()), listOf(identity)), 0))
        assertEquals(SyncOutcome.DONE, app.sync.syncAll())
    }

    @After
    fun tearDown() {
        scenario?.close()
        app.database.close()
        server.web.close()
    }

    /**
     * Compose merkt sich für den ganzen Testlauf, dass es schon ein Bild bestellt hat. Robolectric wirft die
     * Bestellung zwischen zwei Tests weg, danach käme keine Liste mehr an. Deshalb hier wieder auf Anfang.
     */
    private fun unblockFrames() {
        val dispatcher = AndroidUiDispatcher.Main[ContinuationInterceptor]!!
        for (name in listOf("scheduledTrampolineDispatch", "scheduledFrameDispatch")) {
            AndroidUiDispatcher::class.java.getDeclaredField(name).apply { isAccessible = true }.setBoolean(dispatcher, false)
        }
    }

    private fun launch(intent: Intent = Intent(app, MainActivity::class.java)) {
        scenario = ActivityScenario.launch(intent.setClass(app, MainActivity::class.java))
    }

    /** Die Uhr von Android steht in diesen Tests, bis jemand sie weiterdreht. */
    private fun later() = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))

    private fun awaitText(text: String) = compose.waitUntil(WAIT) { later(); compose.onAllNodes(hasText(text, substring = true) or hasContentDescription(text, substring = true)).fetchSemanticsNodes().isNotEmpty() }
    private fun awaitNode(description: String) = compose.waitUntil(WAIT) { later(); compose.onAllNodes(hasContentDescription(description)).fetchSemanticsNodes().isNotEmpty() }
    private fun all(): List<DraftEntity> = runBlocking { dao.all() }
    private fun awaitDraft(what: (DraftEntity) -> Boolean) = compose.waitUntil(WAIT) { later(); all().any(what) }

    private fun writeNew() {
        awaitText("Reise nach Trient")
        compose.onNodeWithContentDescription("Schreiben").performClick()
        awaitNode(TO)
        awaitEditor()
    }

    private fun find(view: View): RichEditText? = view as? RichEditText ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
    private fun <T> editor(act: (RichEditText) -> T): T? {
        var out: T? = null
        scenario!!.onActivity { activity -> out = find(activity.window.decorView)?.let(act) }
        return out
    }
    private fun awaitEditor() = compose.waitUntil(WAIT) { later(); editor { true } == true }

    private fun picture(name: String) {
        val bitmap = compose.onRoot().captureToImage().asAndroidBitmap()
        File("build/ansichten").apply { mkdirs() }.resolve("$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    @Test
    fun `Was getippt ist, übersteht Drehen und das Ende der App`() {
        launch()
        writeNew()
        compose.onNodeWithContentDescription("Betreff").performTextInput("Wochenende")
        editor { it.text.append("Kommst du mit?") }
        // Zuletzt, sonst macht der Wechsel ins nächste Feld aus dem halben Empfänger einen ganzen.
        compose.onNodeWithContentDescription(TO).performTextInput("kim@post.example,")
        compose.onNodeWithContentDescription(TO).performTextInput("no")
        awaitDraft { it.subject == "Wochenende" && "Kommst du mit?" in it.bodyHtml && it.recipientsTo.endsWith("no") }
        assertEquals("Auch ein halber Empfänger bleibt", "kim@post.example, no", all().single().recipientsTo)
        picture("schreiben")

        scenario!!.recreate()
        awaitEditor()
        compose.onNodeWithText("kim@post.example").assertIsDisplayed()
        compose.onNodeWithContentDescription(TO).assertTextContains("no")
        compose.onNodeWithContentDescription("Betreff").assertTextContains("Wochenende")
        assertEquals("Kommst du mit?", editor { it.text.toString() })

        // Ohne die halbe Sekunde Ruhe danach: In den Hintergrund, und Android beendet die App.
        editor { it.text.append(" Bitte.") }
        scenario!!.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        awaitDraft { "Bitte." in it.bodyHtml }
        assertEquals("Der Entwurf, der beim Zurückkommen wieder aufgeht", setOf(all().single().id), app.prefs.heldDrafts)
    }

    @Test
    fun `Schnell getippt fehlt kein Zeichen`() {
        launch()
        writeNew()
        val text = "Schnell getippter Betreff ohne Pause"
        compose.mainClock.autoAdvance = false
        for (c in text) compose.onNodeWithContentDescription("Betreff").performTextInput("$c")
        for (c in "kim@post.example,jo@post.example;nora") compose.onNodeWithContentDescription(TO).performTextInput("$c")
        compose.mainClock.autoAdvance = true
        awaitDraft { it.subject == text && it.recipientsTo == "kim@post.example, jo@post.example, nora" }
    }

    @Test
    fun `Senden fragt nach dem Betreff, geht hinaus und lässt sich zurücknehmen`() {
        sending.undoMs = 60_000
        launch()
        writeNew()
        compose.onNodeWithText("Senden").performClick()
        awaitText("Trage zuerst einen Empfänger ein")
        compose.onNodeWithContentDescription(TO).performTextInput("kim@post")
        compose.onNodeWithContentDescription(TO).performTextInput("@x ")
        compose.onNodeWithText("Senden").performClick()
        awaitText("ist keine Mailadresse")
        assertEquals(DraftState.EDITING, all().single().state)

        compose.onNodeWithText("kim@post@x").performClick()
        compose.onNodeWithText("Entfernen").performClick()
        compose.onNodeWithContentDescription(TO).performTextInput("kim@post.example")
        editor { it.text.append("Anbei der Plan") }
        compose.onNodeWithText("Senden").performClick()
        awaitText("Anhang vergessen?")
        picture("nachfrage-anhang")
        compose.onNodeWithText("Trotzdem senden").performClick()
        awaitText("Wird gesendet")
        compose.waitUntil(WAIT) { later(); sending.sends.isNotEmpty() }
        compose.onNodeWithText("Rückgängig").performClick()
        awaitDraft { it.state == DraftState.EDITING }
        awaitEditor()
        assertEquals("Anbei der Plan", editor { it.text.toString() })
        assertEquals("cancelled", sending.sends.values.single().state)
        assertTrue(sending.delivered.isEmpty())
    }

    @Test
    fun `Ein leerer Entwurf bleibt nicht, ein geschriebener schon`() {
        launch()
        writeNew()
        compose.onNodeWithContentDescription("Schließen, der Entwurf bleibt").performClick()
        compose.waitUntil(WAIT) { later(); all().isEmpty() }
        writeNew()
        editor { it.text.append("Da") }
        compose.onNodeWithContentDescription("Schließen, der Entwurf bleibt").performClick()
        awaitText("Als Entwurf gesichert")
        compose.waitUntil(WAIT) { later(); sending.drafts.size == 1 }
        compose.onNodeWithText("Verwerfen").performClick()
        awaitText("Entwurf verworfen")
        assertEquals(DraftState.DISCARDED, all().single().state)
    }

    @Test
    fun `Antworten bringt Empfänger, Betreff, Zitat und Signatur mit`() {
        launch()
        awaitText("Reise nach Trient")
        app.outgoing.reply(runBlocking { app.database.mails().byMessageId("K", "m1").single().id }, all = false)
        awaitEditor()
        compose.onNodeWithText("nora@post.example").assertIsDisplayed()
        compose.onNodeWithContentDescription("Betreff").assertTextContains("Re: Reise nach Trient")
        compose.onNodeWithText("Signatur").assertExists()
        compose.onNodeWithText("Zitat").assertExists()
        picture("antworten")
        val draft = all().single()
        assertEquals("<m1>", draft.inReplyTo)
        assertTrue(draft.quoteHtml!!, "Text INBOX 1" in draft.quoteHtml && "schrieb nora@post.example:" in draft.quoteHtml)
    }

    @Test
    fun `Ein Entwurf öffnet sich zum Weiterschreiben und nicht wie eine empfangene Mail`() {
        launch()
        runBlocking {
            val id = app.drafts.blank("K", com.hmelj.app.data.compose.Prefill(to = "kim@post.example", subject = "Angefangen", text = "Hallo Kim"))
            app.outgoing.closed(id)
            compose.waitUntil(WAIT) { later(); sending.drafts.size == 1 }
            dao.deleteAll()
            app.sync.syncAll()
        }
        val mail = runBlocking { app.database.mails().idAt("K", "Drafts", "${sending.drafts.keys.single()}")!! }
        awaitText("Reise nach Trient")
        var read = false
        app.outgoing.openMail(mail) { read = true }
        awaitEditor()
        assertFalse(read)
        assertEquals("Hallo Kim", editor { it.text.toString() })
        compose.onNodeWithContentDescription("Betreff").assertTextContains("Angefangen")
    }

    @Test
    fun `Bei doppelt großer Schrift und Querformat bleibt jeder Knopf erreichbar`() {
        RuntimeEnvironment.setFontScale(2f)
        launch()
        writeNew()
        compose.onNodeWithContentDescription(TO).performTextInput("kim@post.example,")
        for (name in listOf("Senden", "Später senden", "Anhängen", "Formatieren", "Optionen für diese Mail", "Schließen, der Entwurf bleibt")) {
            compose.onNodeWithContentDescription(name).assertIsDisplayed().assertHeightIsAtLeast(48.dp)
        }
        picture("schreiben-schrift-200")
        compose.onNodeWithContentDescription("Optionen für diese Mail").performClick()
        awaitText("Priorität")
        picture("optionen-schrift-200")
        RuntimeEnvironment.setQualifiers("+land")
        scenario!!.recreate()
        awaitEditor()
        picture("schreiben-quer-200")
    }

    @Test
    fun `Volles Handy sagt es und verliert nichts`() {
        launch()
        writeNew()
        compose.onNodeWithContentDescription("Betreff").performTextInput("Platz")
        awaitDraft { it.subject == "Platz" }
        limit("(SELECT 1)")
        editor { it.text.append("Zeile\n".repeat(8_000)) }
        awaitText("Das Handy ist voll")
        for (leave in listOf({ compose.onNodeWithContentDescription("Schließen, der Entwurf bleibt").performClick() }, { scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() } })) {
            leave()
            awaitText("Schaffe erst Platz auf dem Handy")
            assertEquals("Der Editor bleibt offen", 48_000, editor { it.text.length })
        }
        limit("1000000")
        awaitDraft { it.bodyHtml.length >= 48_000 }
        compose.waitUntil(WAIT) { later(); compose.onAllNodes(hasText("Das Handy ist voll", substring = true)).fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithContentDescription("Schließen, der Entwurf bleibt").performClick()
        awaitText("Reise nach Trient")
    }

    @Test
    fun `Schließt jemand im selben Moment, in dem das Handy voll wird, kommt der Text später doch an`() {
        launch()
        writeNew()
        compose.onNodeWithContentDescription("Betreff").performTextInput("Platz")
        awaitDraft { it.subject == "Platz" }
        limit("(SELECT 1)")
        editor { it.text.append("Zeile\n".repeat(8_000)) }
        scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }
        awaitText("Das Handy ist voll")
        limit("1000000")
        awaitDraft { it.bodyHtml.length >= 48_000 }
    }

    /** SQLite meldet dann dasselbe wie bei vollem Speicher. */
    private fun limit(pages: String) = runBlocking {
        app.database.useConnection(isReadOnly = false) { connection ->
            val count = if (pages.startsWith("(")) connection.usePrepared("PRAGMA page_count") { it.step(); it.getLong(0).toString() } else pages
            connection.usePrepared("PRAGMA max_page_count = $count") { it.step() }
        }
    }

    // Übersichten

    private fun openPage(page: String) {
        awaitText("Reise nach Trient")
        app.push.open(OpenRequest(null, null, null, null, page))
    }

    @Test
    fun `Am Desktop Geplantes lässt sich verschieben und samt Anhang aufs Handy holen`() {
        val at = System.currentTimeMillis() + 86_400_000
        val body = ServerJson.parseToJsonElement(
            """{"identityId":"i","to":"kim@post.example","subject":"Vom Desktop","html":"<div class=\"compose-body\"><div>Text <b>fett</b></div></div><div class=\"quoted-block\"><table><tbody><tr><td>Z</td></tr></tbody></table></div>",
               "priority":"high","attachments":[{"filename":"Liste.txt","contentType":"text/plain","contentBase64":"SW5oYWx0"}]}""",
        ).jsonObject
        sending.plannedElsewhere(body, at)
        launch()
        openPage(OpenRequest.SCHEDULED)
        awaitText("Vom Desktop")
        picture("geplant")
        compose.onNodeWithText("Vom Desktop").performClick()
        awaitEditor()
        assertEquals("Text fett", editor { it.text.toString() })
        awaitNode("Liste.txt entfernen")
        awaitText("Hohe Priorität")
        val draft = all().single()
        assertEquals("""<div class="quoted-block"><table><tbody><tr><td>Z</td></tr></tbody></table></div>""", draft.quoteHtml)
        assertEquals("Inhalt", File(runBlocking { dao.attachments(draft.id) }.single().storedPath!!).readText())
        assertEquals("cancelled", sending.sends.values.single().state)
        assertTrue("Noch nicht gesichert, also nur auf dem Handy", draft.savedAt == null)
    }

    @Test
    fun `Nachfassen zeigt die Mail ohne Antwort und hakt sie ab`() {
        sending.followUps += ServerJson.parseToJsonElement("""{"id":"f1","accountId":"K","messageId":"<m1>","subject":"Angebot","to":"kim@post.example","sentAt":1800000000000,"dueAt":1800000000000}""").jsonObject
        launch()
        openPage(OpenRequest.FOLLOW_UPS)
        awaitText("Angebot")
        picture("nachfassen")
        compose.onNodeWithText("Nachfragen").performClick()
        awaitEditor()
        compose.onNodeWithContentDescription("Schließen, der Entwurf bleibt").performClick()
        awaitNode("Erledigt: Angebot")
        compose.onNodeWithContentDescription("Erledigt: Angebot").performClick()
        awaitText("Nichts nachzufassen")
        assertTrue(sending.followUps.isEmpty())
    }

    @Test
    fun `Gescheitertes steht im Postausgang mit Grund und Ausweg`() {
        sending.refuse = FakeServer.json(ServerJson.parseToJsonElement("""{"error":"Postfach voll"}"""), 400)
        launch()
        writeNew()
        compose.onNodeWithContentDescription(TO).performTextInput("kim@post.example")
        compose.onNodeWithContentDescription("Betreff").performTextInput("Scheitert")
        compose.onNodeWithText("Senden").performClick()
        awaitText("Nicht gesendet: Scheitert")
        picture("gescheitert")
        compose.onNodeWithText("Bearbeiten").performClick()
        awaitEditor()
        compose.onNodeWithContentDescription("Betreff").assertTextContains("Scheitert")
        assertEquals(DraftState.EDITING, all().single().state)
    }

    // Von anderen Apps

    @Test
    fun `mailto füllt eine neue Mail und sendet nichts`() {
        launch(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:kim@post.example?subject=Hallo&body=Text")))
        awaitEditor()
        compose.onNodeWithText("kim@post.example").assertIsDisplayed()
        compose.onNodeWithContentDescription("Betreff").assertTextContains("Hallo")
        assertEquals("Text", editor { it.text.toString() })
        scenario!!.recreate()
        awaitEditor()
        assertEquals("Drehen fängt nicht noch eine an", 1, all().size)
        assertEquals(DraftState.EDITING, all().single().state)
        assertTrue(sending.sends.isEmpty())
    }

    @Test
    fun `Geteilte Dateien kommen mit, eigene Dateien der App nie`() {
        Robolectric.setupContentProvider(Foreign::class.java, "fremd.example")
        val secret = File(app.filesDir, "geheim.txt").apply { writeText("geheim") }
        val uris = arrayListOf(
            Uri.parse("content://fremd.example/bild"), Uri.fromFile(secret), Uri.parse("content://${app.packageName}.dateien/geheim.txt"),
            Uri.parse("content://0@${app.packageName}.dateien/geheim.txt"), Uri.parse("file:///proc/self/maps"),
        )
        launch(Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/png").putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris).putExtra(Intent.EXTRA_SUBJECT, "Bilder\nBcc: x@y.example"))
        awaitEditor()
        awaitText("4 Dateien ließen sich nicht lesen")
        val files = runBlocking { dao.attachments(all().single().id) }
        assertEquals(listOf("Bild.png"), files.map { it.name })
        assertEquals("Inhalt", File(files.single().storedPath!!).readText())
        assertEquals("Bilder Bcc: x@y.example", all().single().subject)
        compose.onNodeWithContentDescription("Bild.png entfernen").performClick()
        compose.waitUntil(WAIT) { later(); !File(files.single().storedPath!!).exists() }
    }

    @Test
    fun `Ohne Anmeldung nimmt die App nichts an`() {
        assertNotNull(com.hmelj.app.ui.compose.Incoming.read(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:a@b.example"))))
        assertNull(com.hmelj.app.ui.compose.Incoming.read(Intent(Intent.ACTION_VIEW, Uri.parse("https://x.example"))))
        assertNull(com.hmelj.app.ui.compose.Incoming.read(Intent(Intent.ACTION_MAIN)))
    }

    class Foreign : ContentProvider() {
        override fun onCreate() = true
        override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, order: String?): Cursor =
            android.database.MatrixCursor(arrayOf("_display_name", "_size")).apply { addRow(arrayOf<Any>("Bild.png", 6L)) }
        override fun getType(uri: Uri) = "image/png"
        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
            val file = File(context!!.cacheDir, "fremd").apply { writeText("Inhalt") }
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        }
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, args: Array<String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?) = 0
    }

    private companion object {
        const val WAIT = 20_000L
        const val TO = "An, Empfänger eingeben"
    }
}
