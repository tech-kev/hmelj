package com.hmelj.app

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import com.hmelj.app.FakeSending.Companion.text
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.ui.compose.IncomingActivity
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf

/** Ein zweites Fenster der App über einer angefangenen Mail mit Anhang. */
class WindowsTest : ScreenFixture() {
    private val sending by lazy { FakeSending(server) { System.currentTimeMillis() } }
    private val dao get() = app.database.drafts()

    override fun fill() {
        server.folder("INBOX")
        sending.undoMs = 0
        runBlocking {
            app.database.accounts().putDocument(ServerDocumentEntity(Drafts.IDENTITIES, ServerJson.encodeToString(ListSerializer(WireIdentity.serializer()), listOf(WireIdentity("i", "Alex", "alex@post.example", "K", default = true))), 0))
        }
    }

    /** Eine offene Mail mit Empfänger, Betreff und einem Anhang. */
    private fun mailWithFile(): Long {
        launch(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:kim@post.example?subject=Unterlagen&body=Hallo")))
        awaitBody("Hallo")
        val id = runBlocking { dao.all().single().id }
        runBlocking {
            val file = (app.draftFiles.store("Inhalt".byteInputStream(), "Plan.txt", "text/plain") as DraftFiles.Outcome.Done).file
            dao.addAttachment(DraftAttachmentEntity(id, 0, file.name, file.mimeType, file.size, storedPath = file.path), System.currentTimeMillis())
        }
        awaitText("Plan.txt")
        return id
    }

    private fun pass() = runBlocking {
        dao.retryNow()
        app.mailSender.drain()
        app.sync.syncAll()
    }

    private fun attachmentsSent() = sending.sends.values.single { it.subject == "Unterlagen" }.body["attachments"].toString()

    @Test
    fun `Ein weiteres Fenster nimmt der offenen Mail weder Schutz noch Anhang`() {
        val id = mailWithFile()
        scenario!!.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        await { id !in app.drafts.open }
        // Eine fremde App startet hmelj in ihrer eigenen Aufgabe. Android zählt sie nicht zu den Fenstern dieser App.
        val second = Robolectric.buildActivity(MainActivity::class.java, Intent(Intent.ACTION_MAIN)).setup()
        assertEquals("Die offene Mail bleibt geschützt", setOf(id), app.prefs.heldDrafts)
        repeat(4) { pass(); later() }
        assertTrue("Ihre Zeile ist noch da", runBlocking { dao.byId(id) } != null)
        second.pause().stop().destroy()
        scenario!!.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        editor { it.append(" und mehr") }
        tap("Senden")
        await { sending.sends.values.any { it.subject == "Unterlagen" } }
        assertTrue(attachmentsSent(), "Plan.txt" in attachmentsSent())
    }

    @Test
    fun `Verschwindet die Zeile doch, kommt der Anhang mit ihr zurück`() {
        val id = mailWithFile()
        runBlocking { dao.delete(id) }
        repeat(5) { later() }
        editor { it.append(" und mehr") }
        tap("Senden")
        await { sending.sends.values.any { it.subject == "Unterlagen" } }
        assertTrue(attachmentsSent(), "Plan.txt" in attachmentsSent())
    }

    @Test
    fun `Ist auch die Datei weg, fragt die App und sendet nicht einfach ohne sie`() {
        val id = mailWithFile()
        runBlocking {
            File(dao.attachments(id).single().storedPath!!).delete()
            dao.delete(id)
        }
        repeat(5) { later() }
        editor { it.append(" und mehr") }
        tap("Senden")
        awaitText("Ein Anhang fehlt")
        picture("schreiben-anhang-fehlt")
        assertTrue(isShown("Nicht mehr auf dem Handy: Plan.txt."))
        assertTrue(sending.sends.isEmpty())
        tap("So senden")
        await { sending.sends.values.any { it.subject == "Unterlagen" } }
        assertEquals("[]", attachmentsSent())
    }

    @Test
    fun `Geteiltes und mailto gehen an das eine Fenster der App`() {
        val share = Intent(Intent.ACTION_SEND).setType("image/png").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
            .putExtra(Intent.EXTRA_STREAM, Uri.parse("content://fremd.example/bild")).putExtra(Intent.EXTRA_SUBJECT, "Bild")
        val link = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:kim@post.example?subject=Hallo"))
        val manager = app.packageManager
        for (intent in listOf(share, Intent(share).setAction(Intent.ACTION_SEND_MULTIPLE), link, Intent(link).setAction(Intent.ACTION_VIEW))) {
            val targets = manager.queryIntentActivities(Intent(intent).addCategory(Intent.CATEGORY_DEFAULT).setPackage(app.packageName), 0).map { it.activityInfo.name }
            assertEquals("$intent", listOf(IncomingActivity::class.java.name), targets)
            val gate: Activity = Robolectric.buildActivity(IncomingActivity::class.java, intent).create().get()
            val sent = shadowOf(gate).nextStartedActivity
            assertEquals(ComponentName(app, MainActivity::class.java), sent.component)
            val window = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            assertEquals("Nur das Leserecht der anderen App kommt mit", window or (intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION), sent.flags)
            assertEquals(intent.action to intent.data, sent.action to sent.data)
            assertEquals(intent.extras?.names(), sent.extras?.names())
            assertTrue(gate.isFinishing)
        }
    }

    private fun Bundle.names() = keySet().toSet()
}
