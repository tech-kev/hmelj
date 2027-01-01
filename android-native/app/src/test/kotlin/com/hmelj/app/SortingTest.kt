package com.hmelj.app

import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.actions.Receipt
import com.hmelj.app.data.actions.outboxEntries
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ListFolder
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.mail.snoozedItems
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.session.SwipeAction
import com.hmelj.app.sync.AccountGate
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.OutboxSender
import com.hmelj.app.ui.folders.findFolders
import com.hmelj.app.ui.list.MailDates
import com.hmelj.app.ui.list.allowedSwipe
import com.hmelj.app.ui.settings.bytes
import com.hmelj.app.ui.sort.SnoozeChoice
import com.hmelj.app.ui.sort.SnoozeTimes
import com.hmelj.app.ui.sort.doneText
import com.hmelj.app.ui.sort.longMoment
import com.hmelj.app.ui.sort.shortMoment
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Was Listen, Postausgang und „Zurückgestellt“ zeigen, solange Aktionen offen sind, und die Texte dazu. */
@RunWith(RobolectricTestRunner::class)
class SortingTest {
    private val server = FakeServer()
    private val db = HmeljDatabase.inMemory(ApplicationProvider.getApplicationContext())
    private val mails = MailRepository(db)
    private val clock = 1_800_000_000_000L
    private lateinit var sync: MailSync
    private lateinit var sender: OutboxSender
    private lateinit var actions: MailActions

    @Before
    fun setUp() = runBlocking {
        server.folder("INBOX")
        server.folder("Archive", specialUse = "\\Archive")
        server.folder("Trash", specialUse = "\\Trash")
        for (i in 1..4) server.put(FakeServer.Row("INBOX", i, "m$i", "Betreff $i", seen = i % 2 == 0, date = 100L + i))
        server.web.start()
        val client = ServerClient(server.web.url("/"))
        val gate = AccountGate()
        sync = MailSync(db, { client }, gate)
        sender = OutboxSender(db, { client }, gate, sync::syncAccount, sync::loadRemindersHeld, now = { clock })
        actions = MailActions(db, now = { clock }, jobOf = { sender.jobs[it] })
        sync.syncAll()
        Unit
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private suspend fun folder(path: String) = mails.folders().first().single { it.path == path }
    private suspend fun mail(messageId: String) = db.mails().byMessageId("K", messageId).single().id
    private suspend fun inbox() = MailListSpec(folders = listOf(ListFolder("K", folder("INBOX").id)), threaded = false)

    @Test
    fun `Zahlen zählen mit, was noch im Ausgang wartet`() = runBlocking {
        assertEquals(2 to 4, folder("INBOX").let { it.unread to it.total })
        actions.perform(Doing.READ, listOf(mail("m1")))
        actions.perform(Doing.ARCHIVE, listOf(mail("m3")))
        assertEquals(0 to 3, folder("INBOX").let { it.unread to it.total })
        assertEquals(1, folder("Archive").unread)
        sender.drain()
        sync.syncAccount("K")
        assertEquals(0 to 3, folder("INBOX").let { it.unread to it.total })
    }

    @Test
    fun `Nach dem Aufräumen folgt die nächste Zeile, auch wenn die Mail schon weg ist`() = runBlocking {
        val spec = inbox()
        actions.perform(Doing.ARCHIVE, listOf(mail("m3")))
        assertEquals(mail("m2"), mails.following(mail("m3"), spec))
        assertNull(mails.following(mail("m1"), spec))
    }

    @Test
    fun `Alles im Ordner, ohne was dort schon weg ist`() = runBlocking {
        val inbox = listOf(folder("INBOX").id)
        actions.perform(Doing.DELETE, listOf(mail("m1")))
        assertEquals(setOf("m2", "m3", "m4"), actions.allIn(inbox).map { db.mails().byId(it)!!.messageId }.toSet())
        assertEquals(listOf(mail("m3")), actions.allIn(inbox, unreadOnly = true))
        assertEquals(setOf(folder("Trash").id), actions.foldersOf(listOf(mail("m1"))))
    }

    @Test
    fun `Eine Mail verschwindet aus der offenen Unterhaltung, sobald sie im Papierkorb liegt`() = runBlocking {
        val id = mail("m1")
        actions.perform(Doing.DELETE, listOf(id))
        assertEquals(emptyList<Long>(), mails.conversation(id, threaded = true, hideTrashed = true).first().map { it.id })
        assertEquals(listOf(id), mails.conversation(id, threaded = true).first().map { it.id })
    }

    @Test
    fun `Zurückgestellt zeigt offene Aktionen und fällt danach nicht doppelt auf`() = runBlocking {
        suspend fun shown() = snoozedItems(db).first().map { it.subject to it.wakeAt }
        val receipt = actions.perform(Doing.SNOOZE, listOf(mail("m2")), wakeAt = clock + 1_000).receipt!!
        assertEquals(listOf("Betreff 2" to clock + 1_000), shown())
        sender.drain()
        sync.syncAccount("K")
        assertEquals(listOf("Betreff 2" to clock + 1_000), shown())
        actions.resnooze(snoozedItems(db).first().single().record!!, clock + 9_000)
        assertEquals(listOf("Betreff 2" to clock + 9_000), shown())
        sender.drain()
        actions.wake(snoozedItems(db).first().single().record!!)
        assertEquals(emptyList<Any>(), shown())
        sender.drain()
        sync.syncAccount("K")
        assertEquals(emptyList<Any>(), shown())
        assertEquals(1, receipt.count)
    }

    @Test
    fun `Der Postausgang fasst einen Zug zusammen und stellt Gescheitertes nach oben`() = runBlocking {
        actions.perform(Doing.DELETE, listOf(mail("m1"), mail("m2")))
        server.refuse = 403 to "denied"
        sender.drain()
        server.refuse = null
        actions.perform(Doing.ARCHIVE, listOf(mail("m3")))
        val entries = outboxEntries(db).first()
        assertEquals(listOf(Triple(Doing.DELETE, true, 2), Triple(Doing.ARCHIVE, false, 1)), entries.map { Triple(it.doing, it.failed, it.count) })
        assertEquals("INBOX", db.folders().ofAccount("K").single { it.name == entries.first().home }.path)
        actions.acknowledge(entries.first().batch)
        assertEquals(listOf("Betreff 3"), outboxEntries(db).first().map { it.subject })
        actions.cancel(entries.last().batch)
        assertTrue(outboxEntries(db).first().isEmpty())
        assertEquals(4, folder("INBOX").total)
    }

    // Texte und Regeln

    private val berlin = ZoneId.of("Europe/Berlin")
    private fun at(text: String): ZonedDateTime = ZonedDateTime.parse("$text+01:00[Europe/Berlin]")
    private fun choices(now: String) = SnoozeTimes.choices(at(now)).associate { (choice, time) -> choice to time.toLocalDateTime().toString() }

    @Test
    fun `Vorgaben zum Zurückstellen`() {
        // Mittwoch.
        assertEquals(
            mapOf(SnoozeChoice.LATER to "2027-01-06T13:05", SnoozeChoice.TOMORROW to "2027-01-07T08:00", SnoozeChoice.WEEKEND to "2027-01-09T08:00", SnoozeChoice.NEXT_WEEK to "2027-01-11T08:00"),
            choices("2027-01-06T10:05"),
        )
        assertTrue("Abends kein Heute", SnoozeChoice.LATER !in choices("2027-01-06T19:00"))
        // Freitags ist morgen schon Wochenende, das steht nicht zweimal da.
        assertEquals(setOf(SnoozeChoice.TOMORROW, SnoozeChoice.NEXT_WEEK), choices("2027-01-08T20:00").keys)
        assertEquals("Samstag früh ist es noch heute", "2027-01-09T08:00", choices("2027-01-09T06:00")[SnoozeChoice.WEEKEND])
        assertTrue(SnoozeTimes.choices(at("2027-01-10T23:59")).all { it.second > at("2027-01-10T23:59") })
    }

    @Test
    fun `Was die Leiste sagt`() {
        fun receipt(doing: Doing, count: Int, conversation: Boolean = false) = Receipt(doing, (1L..count).toList(), emptyList(), "Reisen".takeIf { doing == Doing.MOVE }, null, conversation)
        assertEquals("Archiviert", doneText(listOf(receipt(Doing.ARCHIVE, 1))))
        assertEquals("2 Mails archiviert", doneText(listOf(receipt(Doing.ARCHIVE, 1), receipt(Doing.ARCHIVE, 1))))
        assertEquals("Unterhaltung mit 3 Mails in den Papierkorb gelegt", doneText(listOf(receipt(Doing.DELETE, 3, true))))
        assertEquals("1.200 Mails verschoben nach „Reisen“", doneText(listOf(receipt(Doing.MOVE, 1200))))
        // Eine Unterhaltung ist eine, auch mit vielen Mails.
        assertEquals("Wird endgültig gelöscht", doneText(listOf(receipt(Doing.DELETE_FOR_GOOD, 1))))
        assertEquals("9 Mails werden endgültig gelöscht", doneText(listOf(receipt(Doing.DELETE_FOR_GOOD, 9))))
        assertEquals("Unterhaltung mit 9 Mails wird endgültig gelöscht", doneText(listOf(receipt(Doing.DELETE_FOR_GOOD, 9, true))))
        assertEquals("Kein Spam, liegt im Posteingang", doneText(listOf(receipt(Doing.NOT_SPAM, 1))))
        assertEquals("2 Mails sind kein Spam und liegen im Posteingang", doneText(listOf(receipt(Doing.NOT_SPAM, 2))))
        assertEquals("Unterhaltung mit 2 Mails ist kein Spam und liegt im Posteingang", doneText(listOf(receipt(Doing.NOT_SPAM, 2, true))))
        val today = LocalDate.of(2027, 1, 6)
        fun short(text: String) = shortMoment(at(text).toInstant().toEpochMilli(), today, berlin)
        assertEquals(listOf("heute, 18:00", "Fr, 08:00", "Mi, 13.01., 08:00", "So, 05.03.2028, 08:00"), listOf("2027-01-06T18:00", "2027-01-08T08:00", "2027-01-13T08:00", "2028-03-05T08:00").map(::short))
        assertEquals("morgen um 08:00 Uhr", longMoment(at("2027-01-07T08:00").toInstant().toEpochMilli(), today, berlin))
    }

    @Test
    fun `Ordner finden, im Namen vor dem Weg`() {
        fun folder(path: String) = FolderEntity(accountId = "K", path = path, name = path.substringAfterLast('/'), parentPath = path.substringBeforeLast('/', "").ifEmpty { null }, role = null)
        val all = listOf("Rechnungen", "Rechnungen/2026", "Alte Rechnungen", "Reisen").map(::folder)
        assertEquals(listOf("Rechnungen", "Alte Rechnungen", "Rechnungen/2026"), findFolders(all, "rech").map { it.folder.path })
        assertEquals("Rechnungen", findFolders(all, "2026 rech").single().way)
        assertEquals(4, findFolders(all, " ").size)
    }

    @Test
    fun `Was in einer Ansicht keinen Sinn hat, macht das Wischen nicht`() {
        assertEquals(SwipeAction.NONE, allowedSwipe(SwipeAction.ARCHIVE, null, inArchive = true))
        assertEquals(SwipeAction.NONE, allowedSwipe(SwipeAction.SNOOZE, FolderRole.TRASH, inArchive = false))
        assertEquals(SwipeAction.DELETE, allowedSwipe(SwipeAction.DELETE, FolderRole.TRASH, inArchive = false))
        assertEquals(SwipeAction.ARCHIVE, allowedSwipe(SwipeAction.ARCHIVE, FolderRole.INBOX, inArchive = false))
    }

    @Test
    fun `Größen und Jahreszahlen`() {
        assertEquals(listOf("22 B", "8,9 KB", "412 KB", "1,8 MB"), listOf(22L, 8_900L, 412_000L, 1_800_000L).map(::bytes))
        val dates = MailDates(LocalDate.of(2027, 1, 6), berlin)
        fun short(text: String) = dates.time(at(text).toInstant().toEpochMilli())
        assertEquals(listOf("28.11.", "28.01.2026"), listOf("2026-11-28T10:00", "2026-01-28T10:00").map(::short))
    }
}
