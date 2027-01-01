package com.hmelj.app

import androidx.room.useWriterConnection
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ListFilter
import com.hmelj.app.data.db.ListFolder
import com.hmelj.app.data.db.ListKey
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.OutboxEntity
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.db.OutboxTargetEntity
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.RemoteMail
import com.hmelj.app.sync.RemovedMail
import com.hmelj.app.sync.RenamedFolder
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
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
            db.folders().insert(FolderEntity(accountId = id, path = path, name = path, parentPath = null, role = null))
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

    private suspend fun apply(account: String, vararg new: RemoteMail, removed: List<RemovedMail> = emptyList(), reset: List<String> = emptyList(), cursor: String? = null) =
        applier.apply(account, ChangeBatch(reset = reset, removed = removed, mails = new.toList(), cursor = cursor), NOW)
    private suspend fun idOf(account: String, messageId: String) = db.mails().byMessageId(account, messageId).single().id

    private suspend fun list(spec: MailListSpec, key: ListKey? = null, size: Int = 50, newer: Boolean = false) = mails.page(spec, key, size, newer)
    private suspend fun find(input: String, account: String? = null) = SearchIndex.terms(input).let { if (it.isEmpty()) emptyList() else mails.searchPage(SearchSpec(it, account), null, 10) }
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
    fun `Eine Unterhaltung kommt aus allen Ordnern außer Papierkorb zusammen`() = runBlocking {
        val trash = db.folders().insert(FolderEntity(accountId = "I", path = "Trash", name = "Papierkorb", parentPath = null, role = FolderRole.TRASH))
        apply(
            "I", mail("1", thread = "a", seen = false), mail("2", thread = "a", path = "Archiv"), mail("3", thread = "a", path = "Trash"), mail("4", thread = "a", flagged = true),
            mail("5", thread = "b", path = "Archiv"),
        )
        // Ungelesen und markiert ist die Zeile, sobald es eine der gezeigten Mails ist.
        val row = list(MailListSpec(listOf(folder("I")), threaded = true)).single()
        assertEquals(listOf("Mail 4", 3, false, true), listOf(row.subject, row.threadCount, row.seen, row.flagged))
        assertEquals(listOf("Mail 1", "Mail 2", "Mail 4"), mails.conversation(row.id, threaded = true).first().map { it.subject })
        assertEquals(listOf("Mail 4"), mails.conversation(row.id, threaded = false).first().map { it.subject })
        // Aus dem Papierkorb geöffnet gehört auch die gelöschte dazu.
        assertEquals(4, mails.conversation(idOf("I", "3"), threaded = true).first().size)
        assertEquals(4, list(MailListSpec(listOf(ListFolder("I", trash)), threaded = true)).single().threadCount)
        // Mit Unterordnern steht nicht je Ordner eine Zeile.
        assertEquals(listOf("Mail 5", "Mail 4"), list(MailListSpec(listOf(folder("I"), folder("I", "Archiv")), threaded = true)).map { it.subject })
        // Ein Filter gilt vor dem Zusammenfassen: Die ungelesene ältere steht allein da.
        assertEquals(listOf("Mail 1"), list(MailListSpec(listOf(folder("I")), setOf(ListFilter.UNREAD), threaded = true)).map { it.subject })
    }

    @Test
    fun `Wieder da steht nur oben`() = runBlocking {
        apply("I", mail("1"), mail("2"))
        val id = db.mails().byMessageId("I", "1").single().id
        db.mails().update(db.mails().byId(id)!!.copy(returnedAt = NOW))
        assertEquals(listOf("Mail 2"), subjects("I"))
        assertEquals(listOf("Mail 1"), mails.returned(MailListSpec(listOf(folder("I")))).first().map { it.subject })
        assertEquals(emptyList<String>(), mails.returned(MailListSpec(listOf(folder("G")))).first().map { it.subject })
    }

    @Test
    fun `Ohne Vorschau vom Server zeigt die Zeile den Anfang des Textes`() = runBlocking {
        apply("I", mail("1"), mail("2"))
        fun id(messageId: String) = runBlocking { db.mails().byMessageId("I", messageId).single().id }
        db.mails().update(db.mails().byId(id("2"))!!.copy(preview = "Vom Server"))
        for (messageId in listOf("1", "2")) mails.storeBody(id(messageId), "<p>x</p>", "  Hallo \n\n  Nora ", emptyList(), NOW)
        assertEquals(listOf("Hallo Nora", "Vom Server"), listOf("1", "2").map { db.mails().byId(id(it))!!.preview })
    }

    // Suche

    @Test
    fun `Suche findet Wortteile im Kopf und Wortanfänge im Text`() = runBlocking {
        apply("I", mail("1", subject = "Ihre Jahresabrechnung"), mail("2", subject = "Grüße", files = listOf("Preisblatt.pdf")), mail("3", subject = "Leer"))
        val id = db.mails().byMessageId("I", "3").single().id
        mails.storeBody(id, "<p>x</p>", "Der Schornsteinfeger kommt am Übergang", emptyList(), NOW)
        suspend fun search(input: String, account: String? = null) = find(input, account).map { it.subject }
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

    @Test
    fun `Suche nimmt jede Eingabe hin`() = runBlocking {
        apply("I", mail("1", subject = "EU-Förderung für Ä. Übel"), mail("2", subject = "Pferd"))
        assertEquals(listOf("EU-Förderung für Ä. Übel"), find("eu").map { it.subject })
        assertEquals(1, find("ä").size)
        // Zusammengesetzt getippt (a und Punkte einzeln), wie es manche Tastaturen liefern.
        assertEquals(1, find("U\u0308bel").size)
        assertEquals(1, find("fö").size)
        val odd = listOf(
            "'", "\"", "\"\"", "*", "a*", "NEAR(a b)", "a OR", "-a", "a:b", "subject:x", "()", "{}", "^a", "\u0000", "\u0308", "😀", "👨‍👩‍👧", "日本語", "ı", "ß", "%", "_", "\\", ";--",
            "\uD83D", "𞤀𞤁", "ꟸ", "\u1ACF\u1AD0", "x".repeat(5_000), "a ".repeat(500), "\u202Egpj",
        )
        for (input in odd) find(input)
        for (first in 0..0xFFFF step 97) find("${first.toChar()}${(first + 1).toChar()} a${first.toChar()}")
    }

    @Test
    fun `Suche kennt Konto, Ordner und Filter`() = runBlocking {
        apply("I", mail("1", seen = false), mail("2", path = "Archiv", files = listOf("a.pdf")), mail("3", path = "Archiv"))
        apply("G", mail("4"))
        val terms = SearchIndex.terms("mail")
        suspend fun hits(spec: SearchSpec) = mails.searchPage(spec, null, 10).map { it.subject.last() }.joinToString("").also { assertEquals(it.length, mails.searchCount(spec, 100)) }
        assertEquals("4321", hits(SearchSpec(terms)))
        assertEquals("321", hits(SearchSpec(terms, "I")))
        assertEquals("32", hits(SearchSpec(terms, "I", listOf(folder("I", "Archiv").folderId))))
        assertEquals("2", hits(SearchSpec(terms, withAttachment = true)))
        assertEquals("1", hits(SearchSpec(terms, unread = true)))
        assertEquals(2, mails.searchCount(SearchSpec(terms), 2))
        // Weiterblättern in beide Richtungen.
        val second = mails.searchPage(SearchSpec(terms), null, 10)[1]
        assertEquals(listOf("Mail 2", "Mail 1"), mails.searchPage(SearchSpec(terms), ListKey(second.date, second.id), 10).map { it.subject })
        assertEquals(listOf("Mail 4"), mails.searchPage(SearchSpec(terms), ListKey(second.date, second.id), 10, newer = true).map { it.subject })
    }

    // Abgleich

    @Test
    fun `Verschieben behält Kennung und Text`() = runBlocking {
        apply("I", mail("7", "<a>"))
        val id = db.mails().byMessageId("I", "a").single().id
        mails.storeBody(id, "<p>Text</p>", "Text", emptyList(), NOW)
        // Erst weg, dann da.
        apply("I", removed = listOf(RemovedMail("INBOX", "7")))
        assertEquals(emptyList<String>(), subjects("I"))
        assertNotNull(db.mails().byId(id)?.orphanedAt)
        apply("I", mail("9", "<a>", path = "Archiv"))
        assertEquals(id, db.mails().byMessageId("I", "a").single().id)
        assertNull(db.mails().byId(id)!!.orphanedAt)
        assertEquals("<p>Text</p>", mails.body(id).first())

        // Erst da, dann weg: Zwilling wird zusammengeführt.
        apply("I", mail("8", "<a>"))
        assertEquals(2, db.mails().byMessageId("I", "a").size)
        apply("I", removed = listOf(RemovedMail("Archiv", "9")))
        assertEquals(id, db.mails().byMessageId("I", "a").single().id)
        assertEquals(listOf("Mail 8"), subjects("I"))
        assertEquals(1, find("mail", null).size)
    }

    @Test
    fun `Kopien bleiben ohne Gmail eigene Mails, bei Gmail sind es Labels`() = runBlocking {
        for (id in listOf("I", "G")) apply(id, mail("1", "<a>"), mail("5", "<a>", path = "Archiv"))
        assertEquals(2, db.mails().byMessageId("I", "a").size)
        val gmail = db.mails().byMessageId("G", "a").single().id
        assertEquals(2, db.mails().addressesOf(gmail).size)
        assertEquals(1, list(MailListSpec(listOf(folder("G"), folder("G", "Archiv")))).size)
        apply("G", removed = listOf(RemovedMail("INBOX", "1")))
        assertNull(db.mails().byId(gmail)!!.orphanedAt)
        assertEquals(listOf("Mail 5"), subjects("G", "Archiv"))
    }

    @Test
    fun `Neue Nummerierung verwechselt keine Mails`() = runBlocking {
        apply("I", mail("1", "<a>", subject = "A"), mail("2", "<b>", subject = "B"), mail("3", "<d>", subject = "D"))
        val (a, b) = idOf("I", "a") to idOf("I", "b")
        mails.storeBody(a, "<p>A</p>", "A", emptyList(), NOW)
        apply("I", reset = listOf("INBOX"))
        assertEquals(3, subjects("I").size)
        // Dieselben Nummern gehören jetzt anderen Mails.
        apply("I", mail("2", "<a>", subject = "A"), mail("1", "<c>", subject = "C"), mail("7", "<b>", subject = "B"))
        assertEquals(a, db.mails().addressByUid(folders.getValue("I" to "INBOX"), "2")!!.mailId)
        assertEquals("<p>A</p>", mails.body(a).first())
        assertEquals(b, idOf("I", "b"))
        assertEquals(BodyState.MISSING, db.mails().byMessageId("I", "c").single().bodyState)

        // Solange der Server den Ordner einliest, bleibt Unbestätigtes stehen.
        applier.removeUnconfirmed("I", listOf("INBOX"), NOW)
        assertEquals(setOf("A", "B", "C", "D"), subjects("I").toSet())
        applier.removeUnconfirmed("I", emptyList(), NOW)
        assertEquals(setOf("A", "B", "C"), subjects("I").toSet())
    }

    @Test
    fun `Ohne Message-ID zählt nach einer Neunummerierung nur, was sicher dieselbe Mail ist`() = runBlocking {
        fun nameless(uid: String, subject: String, size: Long) = mail(uid, null, subject = subject).copy(size = size)
        apply("I", nameless("1", "A", 10), nameless("2", "B", 20))
        val inbox = folders.getValue("I" to "INBOX")
        suspend fun at(uid: String) = db.mails().addressByUid(inbox, uid)!!.mailId
        val (a, b) = at("1") to at("2")
        for (id in listOf(a, b)) mails.storeBody(id, "<p>$id</p>", "x", emptyList(), NOW)
        apply("I", nameless("1", "A neu", 10))
        assertEquals(a, at("1"))
        apply("I", reset = listOf("INBOX"))
        // „1“ ist noch dieselbe, „2“ gehört jetzt einer anderen.
        apply("I", nameless("1", "A", 10), nameless("2", "Ganz andere", 77))
        assertEquals("<p>$a</p>", mails.body(at("1")).first())
        assertTrue(at("2") != b)
        assertNull(mails.body(at("2")).first())
    }

    @Test
    fun `Kommt eine Zeile vor der Meldung über die neue Nummerierung, bleibt sie eine andere Mail`() = runBlocking {
        apply("I", mail("1", "a@x").copy(size = 10))
        val inbox = folders.getValue("I" to "INBOX")
        val first = db.mails().addressByUid(inbox, "1")!!.mailId
        // Dieselbe Nummer, aber schon aus der neuen Zählung und ohne Message-ID.
        apply("I", mail("1", null, subject = "Ganz andere").copy(size = 77))
        val second = db.mails().addressByUid(inbox, "1")!!.mailId
        assertTrue(first != second)
        apply("I", mail("1", null, subject = "Ganz andere").copy(size = 77), mail("2", "a@x").copy(size = 10), reset = listOf("INBOX"))
        assertEquals(first, db.mails().addressByUid(inbox, "2")!!.mailId)
        assertEquals(listOf("Mail 2", "Ganz andere"), subjects("I"))
    }

    @Test
    fun `Zählt ein Ordner neu, gelten seine Nummern auch ohne die Meldung darüber nicht mehr`() = runBlocking {
        val inbox = folders.getValue("I" to "INBOX")
        suspend fun numbered(uidv: String, vararg mails: RemoteMail) {
            val folder = db.folders().ofAccount("I").single { it.id == inbox }.copy(uidValidity = uidv)
            applier.apply("I", ChangeBatch(folders = listOf(folder), mails = mails.toList(), cursor = "1"), NOW)
        }
        numbered("1", mail("1", "a@x"), mail("2", "b@x"))
        numbered("2", mail("2", "a@x"))
        assertEquals(mapOf(idOf("I", "a@x") to ("2" to true)), db.mails().addressesIn(inbox).filter { it.confirmed }.associate { it.mailId to (it.uid to true) })
        numbered("2")
        assertEquals(1, db.mails().addressesIn(inbox).count { it.confirmed })
    }

    @Test
    fun `Ein gelöschter Zielordner lässt die Aktion scheitern, nicht den Abgleich`() = runBlocking {
        apply("I", mail("1", "<a>"), mail("2", "<b>"))
        val archive = folders.getValue("I" to "Archiv")
        val move = db.outbox().enqueue(action("1"), listOf(OutboxTargetEntity(0, idOf("I", "a"), toFolderId = archive)))
        val sent = db.outbox().enqueue(action("2"), listOf(OutboxTargetEntity(0, idOf("I", "b"), toFolderId = archive)))
        db.outbox().setState(sent, OutboxState.ACCEPTED)
        assertEquals(emptyList<String>(), subjects("I"))
        applier.apply("I", ChangeBatch(foldersGone = listOf("Archiv"), mails = listOf(mail("3"))), NOW)
        // Zurück an ihrem Platz, und die Aktion wartet auf den Nutzer.
        assertEquals(listOf("Mail 3", "Mail 1"), subjects("I"))
        assertNull(db.outbox().nextReady(NOW))
        assertEquals(1, db.outbox().targets(move).size)
        applier.apply("I", ChangeBatch(mails = listOf(mail("4"))), NOW)
        assertEquals(3, subjects("I").size)
    }

    @Test
    fun `Ganzer Vergleich erkennt verschobene Mails`() = runBlocking {
        apply("I", mail("1", "<a>"), mail("2", "<b>"))
        val a = idOf("I", "a")
        mails.storeBody(a, "A", "A", emptyList(), NOW)
        applier.beginFull("I", db.folders().ofAccount("I"), "k.0", listOf("INBOX", "Archiv"), NOW)
        apply("I", mail("2", "<b>"), mail("5", "<a>", path = "Archiv"))
        applier.removeUnconfirmed("I", emptyList(), NOW)
        assertEquals(a, idOf("I", "a"))
        assertEquals("A", mails.body(a).first())
        assertEquals(listOf("Mail 2"), subjects("I"))
        assertEquals(listOf("Mail 5"), subjects("I", "Archiv"))
    }

    @Test
    fun `Umbenannter Ordner behält seine Mails und verdrängt das Ziel`() = runBlocking {
        apply("I", mail("1", "<a>"), mail("1", "<x>", path = "Archiv", subject = "Alt"))
        applier.apply("I", ChangeBatch(renamed = listOf(RenamedFolder("INBOX", "Archiv")), mails = listOf(mail("1", "<a>", path = "Archiv")), cursor = "k.2"), NOW)
        assertEquals(listOf("Archiv"), db.folders().ofAccount("I").map { it.path })
        assertEquals(listOf("Mail 1"), list(MailListSpec(listOf(folder("I", "INBOX")))).map { it.subject })
        assertNotNull(db.mails().byMessageId("I", "x").single().orphanedAt)
        applier.apply("I", ChangeBatch(foldersGone = listOf("Archiv")), NOW)
        assertEquals(0, db.folders().ofAccount("I").size)
        assertNotNull(db.mails().byMessageId("I", "a").single().orphanedAt)
    }

    @Test
    fun `Neuer vollständiger Ordner bleibt zum Nachholen vorgemerkt`() = runBlocking {
        fun remote(path: String, rows: String, unread: Int = 0) = FolderEntity(accountId = "I", path = path, name = path, parentPath = null, role = null, rows = rows, unread = unread)
        suspend fun marked() = db.folders().ofAccount("I").filter { it.fetchRows }.map { it.path }
        applier.apply("I", ChangeBatch(folders = listOf(remote("Erster Bezug", FolderRows.COMPLETE))), NOW)
        assertEquals(emptyList<String>(), marked())
        applier.apply("I", ChangeBatch(folders = listOf(remote("Neu", FolderRows.COMPLETE), remote("Liest noch", FolderRows.PENDING), remote("INBOX", FolderRows.COMPLETE)), cursor = "k.1"), NOW)
        assertEquals(listOf("Neu"), marked())
        applier.apply("I", ChangeBatch(folders = listOf(remote("Neu", FolderRows.COMPLETE, 3)), foldersGone = listOf("Neu"), cursor = "k.2", ready = false), NOW)
        assertEquals(listOf("Neu"), marked())
        db.folders().rowsFetched("I", listOf("Neu"))
        assertEquals(emptyList<String>(), marked())
    }

    @Test
    fun `Bei Gmail zählt der Ordner, der etwas Neues meldet`() = runBlocking {
        apply("G", mail("1", "<a>", seen = false), mail("9", "<a>", path = "Archiv", seen = false))
        apply("G", mail("1", "<a>", seen = true))
        // Der andere Ordner weiß es noch nicht.
        apply("G", mail("9", "<a>", path = "Archiv", seen = false))
        assertTrue(db.mails().byId(idOf("G", "a"))!!.seen)
        apply("G", mail("9", "<a>", path = "Archiv", seen = true))
        apply("G", mail("9", "<a>", path = "Archiv", seen = false))
        assertEquals(false, db.mails().byId(idOf("G", "a"))!!.seen)
    }

    @Test
    fun `Gelöscht vorgemerkte Mails sind unsichtbar`() = runBlocking {
        apply("I", mail("1", "<a>"))
        apply("I", mail("1", "<a>").copy(deleted = true))
        assertEquals(emptyList<String>(), subjects("I"))
        apply("I", mail("1", "<a>"))
        assertEquals(listOf("Mail 1"), subjects("I"))
    }

    @Test
    fun `Dasselbe zweimal ändert nichts, geänderter Betreff wird neu gefunden`() = runBlocking {
        repeat(2) { apply("I", mail("1", subject = "Angebot"), cursor = "k.5") }
        assertEquals(listOf("Angebot"), subjects("I"))
        assertEquals("k.5", db.accounts().sync("I")!!.cursor)
        apply("I", mail("1", subject = "Rechnung"))
        assertEquals(0, find("angebot", null).size)
        assertEquals(1, find("rechnung", null).size)
    }

    @Test
    fun `Verwaiste Mails verschwinden samt Suche`() = runBlocking {
        apply("I", mail("1"))
        val id = db.mails().byMessageId("I", "1").single().id
        mails.storeBody(id, "x", "Kessel", emptyList(), NOW)
        apply("I", removed = listOf(RemovedMail("INBOX", "1")))
        assertEquals(0, find("kessel", null).size)
        applier.deleteOrphans(NOW)
        assertNotNull(db.mails().byId(id))
        applier.deleteOrphans(NOW + 1)
        assertNull(db.mails().byId(id))
        val rest = db.useWriterConnection { c -> c.usePrepared("SELECT COUNT(*) FROM mail_text_fts WHERE mail_text_fts MATCH 'kessel'") { it.step(); it.getLong(0) } }
        assertEquals(0L, rest)
    }

    // Ausgang

    private fun action(key: String, notBefore: Long = 0) = OutboxEntity(operationId = key, accountId = "I", kind = "move", payload = "{}", createdAt = NOW, notBefore = notBefore)
    private fun touch(vararg mails: Long) = mails.map { OutboxTargetEntity(0, it) }

    @Test
    fun `Ausgang hält die Reihenfolge je Mail, nicht insgesamt`() = runBlocking {
        apply("I", mail("1"), mail("2"))
        val (a, b) = idOf("I", "1") to idOf("I", "2")
        val outbox = db.outbox()
        val first = outbox.enqueue(action("1", notBefore = NOW + 100), touch(a))
        val second = outbox.enqueue(action("2"), touch(a, b))
        val third = outbox.enqueue(action("3"), touch(b))
        // Die erste wartet noch, die zweite auf sie und die dritte auf die zweite.
        assertNull(outbox.nextReady(NOW))
        assertEquals(first, outbox.nextReady(NOW + 100)!!.id)
        outbox.setState(first, OutboxState.RUNNING)
        assertNull(outbox.nextReady(NOW + 100))
        outbox.setState(first, OutboxState.FAILED, 1, "weg")
        assertEquals(second, outbox.nextReady(NOW)!!.id)
        outbox.remove(second)
        assertEquals(third, outbox.nextReady(NOW)!!.id)
        assertTrue(outbox.targets(second).isEmpty())
    }

    @Test
    fun `Offene Aktionen liegen über dem Serverstand`() = runBlocking {
        apply("I", mail("1", seen = false, thread = "t"), mail("2", seen = false, thread = "t"), mail("3", seen = false))
        val (inbox, archive) = folder("I") to folder("I", "Archiv")
        val id = idOf("I", "2")
        val outbox = db.outbox()
        val read = outbox.enqueue(action("1"), listOf(OutboxTargetEntity(0, id, seen = true)))
        val move = outbox.enqueue(action("2"), listOf(OutboxTargetEntity(0, id, toFolderId = archive.folderId)))
        suspend fun show(folder: ListFolder, vararg filters: ListFilter, threaded: Boolean = false) =
            list(MailListSpec(listOf(folder), filters.toSet(), threaded)).map { Triple(it.subject, it.seen, it.threadCount) }

        assertEquals(listOf(Triple("Mail 3", false, 1), Triple("Mail 1", false, 1)), show(inbox))
        assertEquals(listOf(Triple("Mail 3", false, 1), Triple("Mail 1", false, 2)), show(inbox, threaded = true))
        assertEquals(listOf(Triple("Mail 2", true, 2)), show(archive, threaded = true))
        assertEquals(emptyList<Any>(), show(archive, ListFilter.UNREAD))
        assertEquals(3, list(MailListSpec(listOf(inbox, archive))).size)
        assertEquals(false, db.mails().byId(id)!!.seen)

        // Gescheitert: Sie liegt wieder am alten Platz, das Gelesen bleibt.
        outbox.setState(move, OutboxState.FAILED, 1, "weg")
        assertEquals(listOf(Triple("Mail 3", false, 1), Triple("Mail 2", false, 2)), show(inbox, threaded = true))
        assertEquals(listOf("Mail 3", "Mail 1"), show(inbox, ListFilter.UNREAD).map { it.first })
        outbox.remove(read)
        assertEquals(listOf("Mail 3", "Mail 2", "Mail 1"), show(inbox, ListFilter.UNREAD).map { it.first })
    }

    @Test
    fun `Der Abgleich bestätigt eine Aktion ohne Flackern`() = runBlocking {
        apply("I", mail("1", "<a>"))
        val id = idOf("I", "a")
        mails.storeBody(id, "A", "A", emptyList(), NOW)
        val move = db.outbox().enqueue(action("1"), listOf(OutboxTargetEntity(0, id, toFolderId = folder("I", "Archiv").folderId)))
        db.outbox().setState(move, OutboxState.ACCEPTED)
        assertNull(db.outbox().nextReady(NOW))
        suspend fun check() {
            assertEquals(emptyList<String>(), subjects("I"))
            assertEquals(1, subjects("I", "Archiv").size)
        }
        check()
        apply("I", removed = listOf(RemovedMail("INBOX", "1")))
        check()
        // Bis zum Aufräumen darf eine Mail mit Aktion nicht verschwinden.
        applier.deleteOrphans(NOW + 1)
        apply("I", mail("4", "<a>", path = "Archiv"))
        check()
        db.outbox().remove(move)
        check()
        assertEquals(id, idOf("I", "a"))
    }

    @Test
    fun `Konto entfernen nimmt alles mit`() = runBlocking {
        apply("I", mail("1"))
        db.accounts().delete("I")
        assertEquals(0, db.mails().byMessageId("I", "1").size)
        assertEquals(0, db.folders().ofAccount("I").size)
    }

    private companion object {
        const val NOW = 1_000_000L
    }
}
