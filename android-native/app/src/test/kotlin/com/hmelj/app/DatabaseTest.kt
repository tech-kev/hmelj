package com.hmelj.app

import androidx.room.useWriterConnection
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ListFilter
import com.hmelj.app.data.db.ListFolder
import com.hmelj.app.data.db.ListKey
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.OutboxEntity
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.RemoteMail
import com.hmelj.app.sync.RemovedMail
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Datenmodell, Listen, Suche, Abgleich und Ausgang gegen eine echte SQLite-Datenbank. */
@RunWith(RobolectricTestRunner::class)
class DatabaseTest {
    private val db = HmeljDatabase.inMemory(ApplicationProvider.getApplicationContext())
    private val mails = MailRepository(db)
    private val applier = ChangeApplier(db)
    private lateinit var folders: Map<Pair<String, String>, Long>

    @Before
    fun setUp() = runBlocking {
        db.accounts().upsert(listOf(account("I", AccountKind.IMAP), account("G", AccountKind.GMAIL)))
        folders = listOf("I", "G").flatMap { id -> listOf("INBOX", "Archiv").map { id to it } }.associateWith { (id, path) ->
            db.folders().insert(FolderEntity(accountId = id, path = path, name = path, parentPath = null, role = null, uidValidity = "1"))
        }
    }

    @After
    fun tearDown() = db.close()

    private fun account(id: String, kind: String) = AccountEntity(id, id, "$id@post.example", 0, 0, kind)
    private fun folder(account: String, path: String = "INBOX") = ListFolder(account, folders.getValue(account to path))

    private fun mail(
        uid: String, messageId: String? = "<$uid>", path: String = "INBOX", date: Long = uid.toLongOrNull() ?: 1, subject: String = "Mail $uid",
        seen: Boolean = true, flagged: Boolean = false, thread: String? = null, files: List<String> = emptyList(),
    ) = RemoteMail(path, uid, messageId, thread, subject, "Nora Stein", "nora@post.example", "[]", date, seen = seen, flagged = flagged, attachmentNames = files)

    private suspend fun apply(account: String, vararg new: RemoteMail, removed: List<RemovedMail> = emptyList(), renumbered: Map<String, String> = emptyMap(), cursor: Long? = null) =
        applier.apply(account, ChangeBatch(renumbered, removed, new.toList(), "e", cursor), NOW)

    private suspend fun list(spec: MailListSpec, key: ListKey? = null, size: Int = 50, newer: Boolean = false) = mails.page(spec, key, size, newer)
    private suspend fun subjects(account: String, path: String = "INBOX") = list(MailListSpec(listOf(folder(account, path)))).map { it.subject }

    // Liste

    @Test
    fun `Blättern liefert jede Mail genau einmal, auch bei gleicher Zeit`() = runBlocking {
        apply("I", *Array(25) { mail("${it + 1}", date = (it / 4).toLong()) })
        apply("G", *Array(25) { mail("${it + 1}", messageId = "<g$it>", date = (it / 3).toLong()) })
        val spec = MailListSpec(listOf(folder("I"), folder("G")))
        val all = list(spec, size = 100).map { it.id }
        assertEquals(50, all.toSet().size)

        val paged = mutableListOf<Long>()
        var key: ListKey? = null
        do {
            val page = list(spec, key, 7)
            paged += page.map { it.id }
            key = page.lastOrNull()?.let { ListKey(it.date, it.id) }
        } while (page.size == 7)
        assertEquals(all, paged)

        val middle = list(spec, size = 100)[30]
        assertEquals(all.subList(23, 30), list(spec, ListKey(middle.date, middle.id), 7, newer = true).map { it.id })
    }

    @Test
    fun `Filter gelten gemeinsam`() = runBlocking {
        apply(
            "I", mail("1", seen = false), mail("2", flagged = true), mail("3", seen = false, flagged = true),
            mail("4", seen = false, flagged = true, files = listOf("a.pdf")), mail("5", files = listOf("b.pdf")),
        )
        suspend fun with(vararg filters: ListFilter) = list(MailListSpec(listOf(folder("I")), filters.toSet())).map { it.subject.last().digitToInt() }
        assertEquals(listOf(4, 3, 1), with(ListFilter.UNREAD))
        assertEquals(listOf(4, 3, 2), with(ListFilter.FLAGGED))
        assertEquals(listOf(5, 4), with(ListFilter.ATTACHMENT))
        assertEquals(listOf(4, 3), with(ListFilter.UNREAD, ListFilter.FLAGGED))
        assertEquals(listOf(4), with(ListFilter.UNREAD, ListFilter.FLAGGED, ListFilter.ATTACHMENT))
    }

    @Test
    fun `Eine Unterhaltung ist eine Zeile mit der neuesten Mail`() = runBlocking {
        apply("I", mail("1", thread = "a"), mail("2", thread = "b"), mail("3", thread = "a"), mail("4", thread = "a"), mail("5", messageId = null), mail("6", messageId = null))
        val rows = list(MailListSpec(listOf(folder("I")), threaded = true))
        assertEquals(listOf("Mail 6" to 1, "Mail 5" to 1, "Mail 4" to 3, "Mail 2" to 1), rows.map { it.subject to it.threadCount })
    }

    @Test
    fun `Wieder da steht nur oben`() = runBlocking {
        apply("I", mail("1"), mail("2"))
        val id = db.mails().byMessageId("I", "<1>").single().id
        db.mails().update(db.mails().byId(id)!!.copy(returnedAt = NOW))
        assertEquals(listOf("Mail 2"), subjects("I"))
        assertEquals(listOf("Mail 1"), mails.returned(MailListSpec(listOf(folder("I")))).first().map { it.subject })
        assertEquals(emptyList<String>(), mails.returned(MailListSpec(listOf(folder("G")))).first().map { it.subject })
    }

    // Suche

    @Test
    fun `Suche findet Wortteile im Kopf und Wortanfänge im Text`() = runBlocking {
        apply("I", mail("1", subject = "Ihre Jahresabrechnung"), mail("2", subject = "Grüße", files = listOf("Preisblatt.pdf")), mail("3", subject = "Leer"))
        val id = db.mails().byMessageId("I", "<3>").single().id
        mails.storeBody(id, "<p>x</p>", "Der Schornsteinfeger kommt am Übergang", emptyList(), NOW)
        suspend fun search(input: String, account: String? = null) = mails.search(input, account, 10).map { it.subject }
        assertEquals(listOf("Ihre Jahresabrechnung"), search("rechnung"))
        assertEquals(listOf("Grüße"), search("preisbl"))
        assertEquals(listOf("Grüße"), search("GRUSS").ifEmpty { search("grüß") })
        assertEquals(listOf("Leer"), search("schornst"))
        assertEquals(emptyList<String>(), search("feger"))
        assertEquals(listOf("Leer"), search("ubergang"))
        assertEquals(listOf("Leer"), search("leer schornsteinfeger"))
        assertEquals(emptyList<String>(), search("leer jahresabrechnung"))
        assertEquals(3, search("nora").size)
        assertEquals(emptyList<String>(), search("nora", "G"))
        // Zeichen der Suchsprache sind nur Text.
        assertEquals(emptyList<String>(), search("\"* AND ( OR -"))
        assertEquals(listOf("Leer"), search("\"schornsteinfeger\" *"))
    }

    // Abgleich

    @Test
    fun `Verschieben behält Kennung und Text`() = runBlocking {
        apply("I", mail("7", "<a>"))
        val id = db.mails().byMessageId("I", "<a>").single().id
        mails.storeBody(id, "<p>Text</p>", "Text", emptyList(), NOW)
        // Erst weg, dann da.
        apply("I", removed = listOf(RemovedMail("INBOX", "7")))
        assertEquals(emptyList<String>(), subjects("I"))
        assertNotNull(db.mails().byId(id)?.orphanedAt)
        apply("I", mail("9", "<a>", path = "Archiv"))
        assertEquals(id, db.mails().byMessageId("I", "<a>").single().id)
        assertNull(db.mails().byId(id)!!.orphanedAt)
        assertEquals("<p>Text</p>", mails.body(id).first())

        // Erst da, dann weg: Zwilling wird zusammengeführt.
        apply("I", mail("8", "<a>"))
        assertEquals(2, db.mails().byMessageId("I", "<a>").size)
        apply("I", removed = listOf(RemovedMail("Archiv", "9")))
        assertEquals(id, db.mails().byMessageId("I", "<a>").single().id)
        assertEquals(listOf("Mail 8"), subjects("I"))
        assertEquals(1, mails.search("mail", null, 10).size)
    }

    @Test
    fun `Kopien bleiben ohne Gmail eigene Mails, bei Gmail sind es Labels`() = runBlocking {
        for (id in listOf("I", "G")) apply(id, mail("1", "<a>"), mail("5", "<a>", path = "Archiv"))
        assertEquals(2, db.mails().byMessageId("I", "<a>").size)
        val gmail = db.mails().byMessageId("G", "<a>").single().id
        assertEquals(2, db.mails().addressesOf(gmail).size)
        assertEquals(1, list(MailListSpec(listOf(folder("G"), folder("G", "Archiv")))).size)
        apply("G", removed = listOf(RemovedMail("INBOX", "1")))
        assertNull(db.mails().byId(gmail)!!.orphanedAt)
        assertEquals(listOf("Mail 5"), subjects("G", "Archiv"))
    }

    @Test
    fun `Neue Nummerierung verwechselt keine Mails`() = runBlocking {
        apply("I", mail("1", "<a>", subject = "A"), mail("2", "<b>", subject = "B"))
        val a = db.mails().byMessageId("I", "<a>").single().id
        mails.storeBody(a, "<p>A</p>", "A", emptyList(), NOW)
        // Dieselben Nummern gehören jetzt anderen Mails.
        apply("I", mail("2", "<a>", subject = "A"), mail("1", "<c>", subject = "C"), renumbered = mapOf("INBOX" to "2"))
        assertEquals(a, db.mails().addressByUid(folders.getValue("I" to "INBOX"), "2")!!.mailId)
        assertEquals("<p>A</p>", mails.body(a).first())
        assertNotEquals(a, db.mails().byMessageId("I", "<c>").single().id)
        assertEquals(BodyState.MISSING, db.mails().byMessageId("I", "<c>").single().bodyState)
        assertEquals("2", db.folders().ofAccount("I").first { it.path == "INBOX" }.uidValidity)
    }

    @Test
    fun `Dasselbe zweimal ändert nichts, geänderter Betreff wird neu gefunden`() = runBlocking {
        repeat(2) { apply("I", mail("1", subject = "Angebot"), cursor = 5) }
        assertEquals(listOf("Angebot"), subjects("I"))
        assertEquals(5L, db.accounts().sync("I")!!.cursor)
        apply("I", mail("1", subject = "Rechnung"))
        assertEquals(0, mails.search("angebot", null, 10).size)
        assertEquals(1, mails.search("rechnung", null, 10).size)
    }

    @Test
    fun `Verwaiste Mails verschwinden samt Suche`() = runBlocking {
        apply("I", mail("1"))
        val id = db.mails().byMessageId("I", "<1>").single().id
        mails.storeBody(id, "x", "Kessel", emptyList(), NOW)
        apply("I", removed = listOf(RemovedMail("INBOX", "1")))
        assertEquals(0, mails.search("kessel", null, 10).size)
        applier.deleteOrphans(NOW)
        assertNotNull(db.mails().byId(id))
        applier.deleteOrphans(NOW + 1)
        assertNull(db.mails().byId(id))
        val rest = db.useWriterConnection { c -> c.usePrepared("SELECT COUNT(*) FROM mail_text_fts WHERE mail_text_fts MATCH 'kessel'") { it.step(); it.getLong(0) } }
        assertEquals(0L, rest)
    }

    // Ausgang

    @Test
    fun `Ausgang hält die Reihenfolge je Mail, nicht insgesamt`() = runBlocking {
        apply("I", mail("1"), mail("2"))
        val (a, b) = listOf("<1>", "<2>").map { db.mails().byMessageId("I", it).single().id }
        val outbox = db.outbox()
        fun action(key: String, notBefore: Long = 0) = OutboxEntity(operationId = key, accountId = "I", kind = "move", payload = "{}", createdAt = NOW, notBefore = notBefore)
        val first = outbox.enqueue(action("1", notBefore = NOW + 100), mapOf(a to "{}"))
        val second = outbox.enqueue(action("2"), mapOf(a to "{}", b to "{}"))
        val third = outbox.enqueue(action("3"), mapOf(b to "{}"))
        // Die erste wartet noch, die zweite auf sie und die dritte auf die zweite.
        assertNull(outbox.nextReady(NOW))
        assertEquals(first, outbox.nextReady(NOW + 100)!!.id)
        outbox.setState(first, OutboxState.RUNNING, 1, null, 0)
        assertNull(outbox.nextReady(NOW + 100))
        outbox.setState(first, OutboxState.FAILED, 1, "weg", 0)
        assertEquals(second, outbox.nextReady(NOW)!!.id)
        outbox.delete(second)
        assertEquals(third, outbox.nextReady(NOW)!!.id)
        assertTrue(outbox.targets(second).isEmpty())
    }

    @Test
    fun `Konto entfernen nimmt alles mit`() = runBlocking {
        apply("I", mail("1"))
        db.accounts().delete("I")
        assertEquals(0, db.mails().byMessageId("I", "<1>").size)
        assertEquals(0, db.folders().ofAccount("I").size)
    }

    private companion object {
        const val NOW = 1_000_000L
    }
}
