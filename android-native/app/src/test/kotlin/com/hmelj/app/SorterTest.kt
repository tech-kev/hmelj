package com.hmelj.app

import android.app.NotificationManager
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.WorkManager
import com.hmelj.app.data.actions.ActionKind
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.db.OutboxError
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.push.NoticeMail
import com.hmelj.app.push.PushPayload
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.RemoteMail
import com.hmelj.app.sync.RemovedMail
import com.hmelj.app.ui.sort.Question
import com.hmelj.app.ui.sort.SortSheet
import com.hmelj.app.ui.sort.SortView
import com.hmelj.app.ui.sort.Wish
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Der Weg von der Geste zum Ausgang in der ganzen App, ohne Netz und ohne Sitzung. */
@RunWith(RobolectricTestRunner::class)
@Config(application = HmeljApplication::class)
class SorterTest {
    private val app = ApplicationProvider.getApplicationContext<HmeljApplication>()
    private val db get() = app.database
    private val applier by lazy { ChangeApplier(db) }

    @Before
    fun setUp() = runBlocking {
        // Hier legt Android ihn nicht selbst an. Ohne ihn endet jede Aktion beim Anmelden der Hintergrundarbeit.
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().setExecutor { }.build())
        db.accounts().upsert(listOf(AccountEntity("K", "Privat", "k@post.example", 0, 0, AccountKind.IMAP)))
        fun folder(path: String, use: String? = null) = FolderEntity(accountId = "K", path = path, name = path, parentPath = null, role = null, specialUse = use, rows = FolderRows.COMPLETE, uidValidity = "1")
        applier.apply("K", ChangeBatch(folders = listOf(folder("INBOX"), folder("Spam", "\\Junk"), folder("Trash", "\\Trash")), mails = (1..4).map { row("Spam", it) } + row("INBOX", 5) + row("Trash", 6), cursor = "1"), 1)
    }

    @After
    fun tearDown() = db.close()

    private fun row(folder: String, uid: Int, id: Int = uid) = RemoteMail(folder, "$uid", "m$id", null, "Betreff $id", "Nora", "nora@post.example", "[]", 5L + id, size = 10)
    private suspend fun folder(path: String) = db.folders().ofAccount("K").single { it.path == path }
    private suspend fun mail(id: Int) = db.mails().byMessageId("K", "m$id").single().id
    /** Der Hauptthread ist hier der des Tests, seine Arbeit läuft nur auf Zuruf. */
    private suspend fun <T : Any> waitFor(what: String, value: suspend () -> T?): T {
        repeat(500) {
            shadowOf(Looper.getMainLooper()).idle()
            value()?.let { return it }
            delay(20)
        }
        error("$what fehlt, zuletzt: ${app.messages.current.value?.text}")
    }

    private suspend fun question(): Question = waitFor("Die Rückfrage") { app.sorter.question.value }
    private suspend fun message(part: String) = waitFor(part) { app.messages.current.value?.takeIf { part in it.text } }
    private suspend fun queued() = db.outbox().observeOpen().first().associate { action -> action.kind to db.outbox().targets(action.id).map { it.mailId }.toSet() }

    /** Der Abgleich bringt, was am Desktop geschah. */
    private suspend fun moved(from: String, uid: Int, to: String, newUid: Int) =
        applier.apply("K", ChangeBatch(removed = listOf(RemovedMail(from, "$uid")), mails = listOf(row(to, newUid, uid)), cursor = "2"), 2)

    @Test
    fun `Was während der Rückfrage in den Papierkorb kommt, wird nicht endgültig gelöscht`() = runBlocking<Unit> {
        app.sorter.empty(folder("Spam"))
        val question = question()
        assertEquals("4 Mails kommen in den Papierkorb.", question.text)
        moved("Spam", 2, "Trash", 20)
        app.sorter.confirm(question)
        message("3 Mails in den Papierkorb gelegt")
        assertEquals(null, queued()[ActionKind.DELETE])
        assertEquals(setOf(mail(1), mail(3), mail(4)), queued()[ActionKind.MOVE])
    }

    @Test
    fun `Was während der Rückfrage zurückgeholt wird, bleibt`() = runBlocking<Unit> {
        app.sorter.empty(folder("Trash"))
        val question = question()
        assertEquals("Endgültig löschen", question.button)
        moved("Trash", 6, "INBOX", 60)
        app.sorter.confirm(question)
        message("Nicht gelöscht")
        assertEquals(emptyMap<String, Set<Long>>(), queued())
    }

    @Test
    fun `Zum Teil schon im Papierkorb - die Rückfrage sagt es, und jede geht ihren Weg`() = runBlocking<Unit> {
        app.sorter.perform(Wish(Doing.DELETE, listOf(mail(5), mail(6)), SortView(), exact = true))
        val question = question()
        assertEquals("2 Mails löschen?" to "Eine davon verschwindet endgültig, der Rest kommt in den Papierkorb.", question.title to question.text)
        app.sorter.confirm(question)
        message("In den Papierkorb gelegt")
        assertEquals(setOf(mail(6)) to setOf(mail(5)), queued()[ActionKind.DELETE] to queued()[ActionKind.MOVE])
        assertNull(app.sorter.question.value)
    }

    @Test
    fun `Zählt die Rückfrage mehr Mails als gewählte Zeilen, sagt sie warum`() = runBlocking<Unit> {
        val trash = folder("Trash").id
        // Zwei Mails einer Unterhaltung im Papierkorb, gewählt ist eine Zeile.
        applier.apply("K", ChangeBatch(mails = listOf(row("Trash", 7).copy(threadId = "t"), row("Trash", 8).copy(threadId = "t")), cursor = "2"), 2)
        app.sorter.perform(Wish(Doing.DELETE, listOf(mail(7)), SortView(listOf(trash), threaded = true)))
        val question = question()
        assertEquals("2 Mails endgültig löschen?" to "Sie lassen sich danach nicht zurückholen. Unterhaltungen zählen mit allen ihren Mails.", question.title to question.text)
        app.sorter.decline()
        app.sorter.perform(Wish(Doing.DELETE, listOf(mail(6)), SortView(listOf(trash), threaded = true)))
        assertEquals("Sie lässt sich danach nicht zurückholen.", question().text)
    }

    @Test
    fun `Der Hinweis auf einen fehlenden Ordner geht erst, wenn ein neuer gewählt ist`() = runBlocking<Unit> {
        app.sorter.perform(Wish(Doing.MOVE, listOf(mail(5)), SortView(), target = folder("Spam").id))
        val action = waitFor("Die Aktion") { db.outbox().observeOpen().first().singleOrNull() }
        db.outbox().setState(action.id, OutboxState.FAILED, error = OutboxError.FOLDER_GONE)
        assertEquals(1, db.outbox().observeFailed().first())
        app.sorter.chooseFolder(listOf(mail(5)), SortView(), replaces = action.batch)
        val sheet = waitFor("Das Blatt") { app.sorter.sheet.value as? SortSheet.Move }
        app.sorter.closeSheet()
        assertEquals(1, db.outbox().observeFailed().first())
        app.sorter.perform(Wish(Doing.MOVE, sheet.rows, sheet.view, target = folder("Trash").id, replaces = sheet.replaces))
        waitFor("Das Quittieren") { Unit.takeIf { db.outbox().observeFailed().first() == 0 } }
        assertEquals(mapOf(ActionKind.MOVE to setOf(mail(5))), queued())
    }

    @Test
    fun `Wer eine Mail offline wegräumt, sieht auch ihre Benachrichtigung nicht mehr`() = runBlocking<Unit> {
        val manager = app.getSystemService(NotificationManager::class.java)
        val payload = PushPayload.parse(ServerJson.parseToJsonElement("""{"title":"Nora","body":"Hallo","tag":"t5","data":{"accountId":"K","folder":"INBOX","uid":5}}""").jsonObject)
        app.push.notifier.show(payload, NoticeMail(mail(5), "Nora", "Hallo", "", false), false)
        assertEquals(1, manager.activeNotifications.count { it.tag == "t5" })
        app.sorter.perform(Wish(Doing.DELETE, listOf(mail(5)), SortView(listOf(folder("INBOX").id))))
        waitFor("Das Verschwinden") { Unit.takeIf { manager.activeNotifications.none { it.tag == "t5" } } }
    }

    @Test
    fun `Was der Server nach einer Lücke nachreicht, meldet das Handy nicht, wenn der Nutzer es schon verschoben hat`() = runBlocking<Unit> {
        val manager = app.getSystemService(NotificationManager::class.java)
        fun notice(path: String, uid: Int, id: Int) = ServerJson.parseToJsonElement(
            """{"title":"Nora","body":"Hallo","tag":"n$id","data":{"accountId":"K","folder":"$path","uid":$uid,"messageId":"<m$id>"},"catchUp":true}""",
        ).jsonObject
        app.actions.perform(Doing.MOVE, listOf(mail(5)), listOf(folder("INBOX").id), target = folder("Spam").id)
        // Erledigt und abgeglichen. Der Server nennt in der Meldung schon den neuen Ordner.
        db.outbox().observeOpen().first().forEach { db.outbox().remove(it.id) }
        moved("INBOX", 5, "Spam", 15)
        app.push.events.handle("notify", 1, notice("Spam", 15, 5))
        app.push.events.handle("notify", 2, notice("Spam", 1, 1))
        assertEquals(listOf("n1"), manager.activeNotifications.mapNotNull { it.tag }.filter { it.startsWith("n") })
    }
}
