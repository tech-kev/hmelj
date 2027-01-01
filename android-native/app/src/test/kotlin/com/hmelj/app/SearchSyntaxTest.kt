package com.hmelj.app

import androidx.room.immediateTransaction
import androidx.room.useWriterConnection
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.WireRow
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.search.FolderTerm
import com.hmelj.app.data.search.SearchSyntax
import com.hmelj.app.data.search.SearchTerm
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.toMail
import java.time.ZoneId
import java.util.TimeZone
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Die Suche bedeutet dasselbe wie im Web: verglichen mit dem, was Weboberfläche und Server sagen (suche.json, erzeugt von test-server/suche.mjs). */
@RunWith(RobolectricTestRunner::class)
class SearchSyntaxTest {
    @Serializable
    private data class Term(val field: String? = null, val text: String)

    @Serializable
    private data class InFolder(val text: String, val quoted: Boolean, val excluded: Boolean)

    @Serializable
    private data class Syntax(val input: String, val required: List<Term>, val excluded: List<Term>, val folders: List<InFolder>, val rest: String)

    @Serializable
    private data class Size(val text: String, val bytes: Long? = null)

    @Serializable
    private data class Day(val text: String, val day: String? = null)

    @Serializable
    private data class Window(val now: Long, val field: String, val text: String, val from: Long? = null, val to: Long? = null)

    @Serializable
    private data class Folder(val path: String, val name: String, val specialUse: String? = null, val parent: String? = null, val hidden: Boolean = false)

    @Serializable
    private data class Account(val name: String, val account: Map<String, String>, val folders: List<Folder>)

    @Serializable
    private data class Place(val account: String, val query: String, val paths: List<String>, val unknown: List<String>)

    @Serializable
    private data class Hits(val query: String, val uids: List<Int>)

    @Serializable
    private data class Golden(
        val syntax: List<Syntax>, val sizes: List<Size>, val days: List<Day>, val windows: List<Window>, val accounts: List<Account>, val folders: List<Place>, val mails: List<JsonObject>, val hits: List<Hits>,
    )

    private val golden by lazy { ServerJson.decodeFromString(Golden.serializer(), javaClass.getResource("/suche.json")!!.readText()) }
    private val db = HmeljDatabase.inMemory(ApplicationProvider.getApplicationContext())
    private val mails = MailRepository(db)
    private val zone = TimeZone.getDefault()

    @Before
    fun setUp() = TimeZone.setDefault(TimeZone.getTimeZone("Europe/Berlin"))

    @After
    fun tearDown() {
        TimeZone.setDefault(zone)
        db.close()
    }

    @Test
    fun `zerlegt jede Eingabe wie die Weboberfläche`() {
        for (case in golden.syntax) {
            val words = SearchSyntax.parse(case.input)
            assertEquals(case.input, case.required.map { SearchTerm(it.field, it.text) }, words.required)
            assertEquals(case.input, case.excluded.map { SearchTerm(it.field, it.text) }, words.excluded)
            val (folders, rest) = SearchSyntax.splitFolders(case.input)
            assertEquals(case.input, case.folders.map { FolderTerm(it.text, it.quoted, it.excluded) }, folders)
            assertEquals(case.input, case.rest, rest)
        }
    }

    @Test
    fun `liest Größen, Tage und Zeiträume gleich`() {
        for (case in golden.sizes) assertEquals(case.text, case.bytes, SearchSyntax.parseSize(case.text))
        for (case in golden.days) assertEquals(case.text, case.day, SearchSyntax.parseDay(case.text)?.let { "${it.year}-${it.monthValue}-${it.dayOfMonth}" })
        for (case in golden.windows) {
            assertEquals("$case", SearchSyntax.Window(case.from, case.to), SearchSyntax.dateWindow(SearchTerm(case.field, case.text), case.now, ZoneId.of("Europe/Berlin")))
        }
    }

    @Test
    fun `in findet dieselben Ordner`() {
        val roles = mapOf("sentFolder" to "sent", "draftsFolder" to "drafts", "trashFolder" to "trash", "junkFolder" to "junk", "archiveFolder" to "archive")
        for (case in golden.folders) {
            val account = golden.accounts.single { it.name == case.account }
            val folders = account.folders.map { FolderEntity(accountId = "x", path = it.path, name = it.name, parentPath = it.parent, role = null, specialUse = it.specialUse, hidden = it.hidden) }
            val found = SearchSyntax.resolveFolders(SearchSyntax.splitFolders(case.query).first, folders, account.account.mapKeys { roles.getValue(it.key) })
            assertEquals("${case.account}: ${case.query}", case.paths, found.found.map { it.path })
            assertEquals("${case.account}: ${case.query}", case.unknown, found.unknown)
        }
    }

    private suspend fun store(rows: List<JsonObject>) {
        db.accounts().upsert(listOf(AccountEntity("a", "a", "a@beispiel.example", 0, 0, AccountKind.IMAP)))
        db.folders().insert(FolderEntity(accountId = "a", path = "INBOX", name = "INBOX", parentPath = null, role = null))
        val wire = rows.map { row ->
            val fields = HashMap<String, JsonElement>(row)
            fields["folder"] = JsonPrimitive("INBOX")
            fields["messageId"] = JsonPrimitive("<${row.getValue("uid")}>")
            ServerJson.decodeFromJsonElement(WireRow.serializer(), JsonObject(fields))
        }
        ChangeApplier(db).apply("a", ChangeBatch(mails = wire.map { it.toMail() }, cursor = "1"), 1)
    }

    private suspend fun search(query: String): List<String> {
        val words = SearchSyntax.parse(query)
        return mails.searchPage(SearchSpec(words.required, excluded = words.excluded), null, 1000).map { it.subject }
    }

    @Test
    fun `findet dieselben Mails wie der Server`() = runBlocking {
        store(golden.mails)
        val ids = golden.mails.associate { mail ->
            val uid = (mail.getValue("uid") as JsonPrimitive).content
            val id = db.mails().idAt("a", "INBOX", uid)!!
            // Die Namen ihrer Anhänge lernt die App sonst beim Laden des Textes. Hier geht es darum, was die Zeile allein verrät.
            db.useWriterConnection { connection ->
                connection.immediateTransaction {
                    com.hmelj.app.data.db.SearchIndex.putText(this, id, (mail.getValue("body") as JsonPrimitive).content)
                    usePrepared("UPDATE mail SET bodyState = 1 WHERE id = $id") { it.step() }
                }
            }
            id to uid.toInt()
        }
        val wrong = mutableListOf<String>()
        for (case in golden.hits) {
            val words = SearchSyntax.parse(case.query)
            val spec = SearchSpec(words.required, excluded = words.excluded)
            val found = mails.searchPage(spec, null, 1000).map { ids.getValue(it.id) }.sorted()
            if (found != case.uids) wrong += "${case.query}: zu viel ${found - case.uids.toSet()}, fehlt ${case.uids - found.toSet()}"
            assertEquals(found.size, mails.searchCount(spec, 1000))
        }
        assertTrue("${wrong.size} von ${golden.hits.size} Suchen weichen ab:\n${wrong.take(30).joinToString("\n")}", wrong.isEmpty())
        assertTrue(golden.hits.size > 500)
    }

    @Test
    fun `bewusste Unterschiede zum Web`() = runBlocking {
        fun row(uid: Int, subject: String, original: String? = null, files: String? = "") = buildJsonObject {
            put("uid", JsonPrimitive(uid))
            put("subject", JsonPrimitive(subject))
            if (original != null) put("subjectOriginal", JsonPrimitive(original))
            put("hasAttachment", JsonPrimitive(files != ""))
            if (files != null) put("attachmentNames", JsonPrimitive(files))
        }
        store(listOf(row(1, "Grüße von José"), row(2, "Neue EU-Regeln", original = "[Verteiler] Neue EU-Regeln"), row(3, "Museum", files = " Lageplan.pdf "), row(4, "Nur 5 €", files = null), row(5, "50 % weniger C#")))
        // Akzente sind auch im Betreff egal.
        assertEquals(listOf("Grüße von José"), search("jose"))
        // Zwei Zeichen zählen nur am Wortanfang, sonst käme das Museum mit.
        assertEquals(listOf("Neue EU-Regeln"), search("eu"))
        // Ohne Feld findet es auch Anhangnamen, schließt deswegen aber nichts aus.
        assertEquals(listOf("Museum"), search("lageplan"))
        assertEquals(listOf("Museum"), search("museum -lageplan"))
        // Der Betreff vor den Betreffregeln zählt mit, wie in der Liste im Web.
        assertEquals(listOf("Neue EU-Regeln"), search("subject:verteiler"))
        // Wie die Anhänge heißen, weiß hier niemand: weder dafür noch dagegen.
        assertEquals(emptyList<String>(), search("subject:nur filetype:pdf"))
        assertEquals(emptyList<String>(), search("subject:nur -filetype:pdf"))
        // Kurzes mit Satzzeichen steht in keinem Verzeichnis und wird trotzdem gefunden.
        assertEquals(listOf("Nur 5 €"), search("€"))
        assertEquals(listOf("50 % weniger C#"), search("c#"))
        assertEquals(listOf("50 % weniger C#"), search("subject:%"))
        assertEquals(emptyList<String>(), search("name"))
        // Mit dem Text kommen die Namen.
        val id = db.mails().idAt("a", "INBOX", "4")!!
        mails.storeBody(id, "<p>Hallo</p>", "Hallo", listOf(AttachmentEntity(id, 0, "Preis.pdf", "application/pdf", 1, null, false, null, null)), 1)
        assertEquals(listOf("Nur 5 €"), search("subject:nur filetype:pdf"))
        assertEquals(listOf("Nur 5 €"), search("subject:nur -filetype:doc"))
    }
}
