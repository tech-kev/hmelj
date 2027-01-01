package com.hmelj.app

import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.actions.Receipt
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.sync.ActionResult
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.MailAt
import com.hmelj.app.sync.RemoteMail
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Bei Gmail sind Ordner Labels: Eine Aktion nimmt meist nur eines davon weg. */
@RunWith(RobolectricTestRunner::class)
class OutboxGmailTest {
    private val db = HmeljDatabase.inMemory(ApplicationProvider.getApplicationContext())
    private val applier = ChangeApplier(db)
    private val actions = MailActions(db, now = { 1L })

    @Before
    fun setUp() = runBlocking {
        db.accounts().upsert(listOf(AccountEntity("G", "G", "g@post.example", 0, 0, AccountKind.GMAIL, boxes = """{"archive":"Archiv","junk":"[Gmail]/Spam"}""")))
        fun folder(path: String, rows: String, use: String? = null) = FolderEntity(accountId = "G", path = path, name = path, parentPath = null, role = null, specialUse = use, rows = rows, uidValidity = "7".takeIf { rows != FolderRows.NONE })
        fun row(path: String, uid: String, labels: List<String>? = null) = RemoteMail(path, uid, "a", null, "Betreff", "Nora", "nora@post.example", "[]", 5, size = 10, labels = labels)
        applier.apply(
            "G",
            ChangeBatch(
                folders = listOf(
                    folder("INBOX", FolderRows.COMPLETE), folder(ALL, FolderRows.COMPLETE, "\\All"), folder("[Gmail]/Trash", FolderRows.COMPLETE, "\\Trash"), folder("[Gmail]/Spam", FolderRows.COMPLETE, "\\Junk"),
                    folder("Archiv", FolderRows.NONE), folder("Reisen", FolderRows.NONE), folder("[Gmail]/Starred", FolderRows.NONE, "\\Flagged"),
                ),
                mails = listOf(row("INBOX", "1"), row(ALL, "11", listOf("\\Inbox", "Reisen"))), cursor = "1",
            ),
            1,
        )
    }

    @After
    fun tearDown() = db.close()

    private suspend fun id(path: String) = db.folders().ofAccount("G").single { it.path == path }.id
    private suspend fun mail() = db.mails().byMessageId("G", "a").single().id

    private suspend fun shown(): Set<String> {
        val names = db.folders().ofAccount("G").associate { it.id to it.path }
        return db.mails().visiblePlaces(listOf(mail())).map { names.getValue(it.folderId) }.toSet() - "Zurückgestellt"
    }

    private suspend fun does(doing: Doing, view: String, target: String? = null): Receipt =
        actions.perform(doing, listOf(mail()), listOf(id(view)), target?.let { id(it) }, wakeAt = 99).receipt!!

    private suspend fun answer(now: MailAt?) {
        val action = db.outbox().nextReady(2)!!
        db.outbox().begin(action.id, action.payload)
        applier.settle(db.outbox().byId(action.id)!!, listOf(ActionResult(0, ActionResult.DONE, now)), 2)
    }

    /** Vor und nach der Antwort steht dasselbe da, auch nach der Rücknahme. */
    private suspend fun check(doing: Doing, view: String, target: String?, now: MailAt?, expected: Set<String>) {
        val before = shown()
        val receipt = does(doing, view, target)
        assertEquals("$doing aus $view", expected, shown())
        answer(now)
        assertEquals("$doing aus $view, eingetragen", expected, shown())
        actions.undo(receipt)
        assertEquals("$doing aus $view, zurück", before, shown())
        answer(if (view == "Reisen") MailAt(view, null, null) else MailAt("INBOX", "2", "7"))
        assertEquals("$doing aus $view, zurück und eingetragen", before, shown())
    }

    @Test
    fun `Archivieren und Verschieben nehmen nur das gezeigte Label`() = runBlocking {
        assertEquals(setOf("INBOX", ALL, "Reisen"), shown())
        check(Doing.ARCHIVE, "INBOX", null, MailAt("Archiv", "5", null), setOf(ALL, "Reisen", "Archiv"))
        check(Doing.ARCHIVE, "Reisen", null, MailAt("Archiv", "6", null), setOf("INBOX", ALL, "Archiv"))
        // Aus „Alle Nachrichten“ verschwindet nichts.
        check(Doing.ARCHIVE, ALL, null, MailAt("Archiv", "7", null), setOf("INBOX", ALL, "Reisen", "Archiv"))
        check(Doing.SNOOZE, "INBOX", null, MailAt("Zurückgestellt", "1", null), setOf(ALL, "Reisen"))
    }

    @Test
    fun `Löschen nimmt sie überall weg`() = runBlocking {
        check(Doing.DELETE, "INBOX", null, MailAt("[Gmail]/Trash", "3", "7"), setOf("[Gmail]/Trash"))
    }

    @Test
    fun `Ein Label ohne Nummern nennt den Ordner und die Kennung der Mail`() = runBlocking {
        val target = does(Doing.MOVE, "Reisen", "INBOX").entries.single().targets.single()
        assertEquals("Reisen" to "a", target.path to target.messageId)
        assertNull(target.uid)
        // Für Markierungen gibt es immer eine richtige Nummer.
        val star = does(Doing.STAR, "Reisen").entries.single().targets.single()
        assertEquals("INBOX" to "1", star.path to star.uid)
        assertEquals(true, "[Gmail]/Starred" in shown())
    }

    private companion object {
        const val ALL = "[Gmail]/All Mail"
    }
}
