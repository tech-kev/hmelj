package com.hmelj.app

import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.sync.AccountGate
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.OutboxSender
import com.hmelj.app.sync.SyncOutcome
import kotlinx.coroutines.flow.first
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before

/** Ein Handy mit Ausgang und ein nachgestellter Server mit ein paar Mails. */
abstract class OutboxFixture {
    protected val server = FakeServer()
    protected val db = HmeljDatabase.inMemory(ApplicationProvider.getApplicationContext())
    protected var clock = 1_800_000_000_000L
    protected lateinit var client: ServerClient
    protected lateinit var sync: MailSync
    protected lateinit var sender: OutboxSender
    protected lateinit var actions: MailActions

    @Before
    fun setUpServer() {
        for (path in listOf("INBOX", "Reisen", "Reisen/2027")) server.folder(path)
        server.folder("Archive", specialUse = "\\Archive")
        server.folder("Archive/Rechnungen")
        server.folder("Spam", specialUse = "\\Junk")
        server.folder("Trash", specialUse = "\\Trash")
        for (i in 1..8) server.put(FakeServer.Row("INBOX", i, "m$i", "Betreff $i", seen = i % 2 == 0))
        for (i in 1..3) server.put(FakeServer.Row("Reisen", i, "r$i", "Reise $i", date = 100L + i))
        server.web.start()
        client = ServerClient(server.web.url("/"))
        restart()
    }

    /** Ab so vielen Mails legt das Handy eine Serveraufgabe an, und so viele Änderungen holt es auf einmal. Gilt ab [restart]. */
    protected var jobFrom = MailActions.JOB_FROM
    protected var pageSize = 500

    /** Ein neuer Prozess: Nur die Datenbank bleibt. */
    protected fun restart() {
        val gate = AccountGate()
        sync = MailSync(db, { client }, gate, pageSize = pageSize)
        sender = OutboxSender(db, { client }, gate, sync::syncAccount, sync::loadRemindersHeld, now = { clock })
        actions = MailActions(db, now = { clock }, jobOf = { sender.jobs[it] }, jobFrom = jobFrom)
    }

    @After
    fun tearDownServer() {
        db.close()
        server.web.close()
    }

    protected suspend fun folder(path: String) = db.folders().ofAccount("K").single { it.path == path }.id
    protected suspend fun mail(messageId: String) = db.mails().byMessageId("K", messageId).single().id

    /** Was der Nutzer sieht: Ordner, Kennung, gelesen, markiert. */
    protected suspend fun shown(): Set<String> {
        val folders = db.folders().ofAccount("K").associateBy { it.id }
        val ids = db.mails().someOf("K", 1_000_000)
        val mails = ids.chunked(MANY).flatMap { db.mails().byIds(it) }.associateBy { it.id }
        val overlays = ids.chunked(MANY).flatMap { db.mails().overlays(it) }.associateBy { it.mailId }
        return ids.chunked(MANY).flatMap { db.mails().visiblePlaces(it) }.filter { folders.getValue(it.folderId).path != "Snoozed" }.map { place ->
            val mail = mails.getValue(place.mailId)
            val overlay = overlays[mail.id]
            "${folders.getValue(place.folderId).path} ${mail.messageId ?: mail.subject} ${overlay?.seen ?: mail.seen} ${overlay?.flagged ?: mail.flagged}"
        }.toSet()
    }

    protected fun onServer() = server.mails.values.filter { it.folder != "Snoozed" }.map { "${it.folder} ${it.messageId ?: it.subject} ${it.seen} ${it.flagged}" }.toSet()

    /** Handy und Server sind sich einig, auch bei Nummern und Zahlen, und nichts ist offen. */
    protected suspend fun assertSame(hint: String = "") {
        assertEquals(hint, onServer(), shown())
        for (folder in db.folders().ofAccount("K")) {
            val rows = server.mails.values.filter { it.folder == folder.path }
            assertEquals("$hint ${folder.path}", rows.map { "${it.uid}" }.toSet(), db.mails().addressesIn(folder.id).map { it.uid }.toSet())
            assertEquals("$hint Ungelesene in ${folder.path}", rows.count { !it.seen }, folder.unread)
        }
        assertEquals(hint, emptyList<String>(), db.outbox().accountsWaiting())
        assertTrue(hint, db.mails().someOf("K", 1_000_000).chunked(MANY).all { db.mails().overlays(it).isEmpty() })
    }

    protected suspend fun settle() {
        repeat(20) {
            clock += 1_000_000
            if (sender.drain().state == Drained.EMPTY) return
        }
        error("Der Ausgang wird nicht leer: ${db.outbox().observeOpen().first()}")
    }

    protected suspend fun start() = assertEquals(SyncOutcome.DONE, sync.syncAll())

    private companion object {
        const val MANY = 10_000
    }
}
