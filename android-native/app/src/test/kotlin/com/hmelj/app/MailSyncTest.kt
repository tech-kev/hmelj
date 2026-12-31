package com.hmelj.app

import android.content.Context
import androidx.room.useReaderConnection
import androidx.room.useWriterConnection
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.FakeServer.Row
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ListFilter
import com.hmelj.app.data.db.ListFolder
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.session.Session
import com.hmelj.app.data.session.SessionStore
import com.hmelj.app.data.session.ServerLink
import com.hmelj.app.data.storage.LocalData
import com.hmelj.app.sync.AccountSync
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.sync.assignRoles
import com.hmelj.app.sync.folderName
import java.io.File
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Der Abgleich über alle Konten, die Sitzung und das Abmelden. */
@RunWith(RobolectricTestRunner::class)
class MailSyncTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val server = FakeServer()
    private val db = HmeljDatabase.inMemory(context)
    private val client by lazy { ServerClient(server.web.url("/")) }
    private val sync = MailSync(db, { client })

    @Before
    fun setUp() {
        server.web.start()
        server.folder("INBOX", specialUse = "\\Inbox")
        server.put(Row("INBOX", 1, "m1", "Eins"))
        server.accounts = listOf("A", "B")
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private suspend fun accounts() = db.accounts().observeAll().first().map { it.id }

    @Test
    fun `Konten in der Reihenfolge des Servers, neue kommen dazu`() = runBlocking {
        server.settings = """{"accountOrder":["B","A"],"unifiedInbox":false}"""
        assertEquals(SyncOutcome.DONE, sync.syncAll())
        assertEquals(listOf("B", "A"), accounts())
        assertTrue("false" in db.accounts().observeDocument(MailSync.SETTINGS).first()!!)
        server.accounts = listOf("A", "B", "C")
        assertEquals(SyncOutcome.DONE, sync.syncAll())
        assertEquals(listOf("B", "A", "C"), accounts())
    }

    @Test
    fun `Ein Konto verschwindet nur, wenn es auch in der Liste fehlt`() = runBlocking {
        sync.syncAll()
        val mail = db.mails().byMessageId("B", "m1").single().id
        val gone = """{"error":"x","code":"account-gone"}"""
        server.fault = { if ("changes" in server.requests.last()) MockResponse(code = 404, body = gone) else null }
        assertEquals(SyncOutcome.FAILED, sync.syncAccount("B"))
        assertNotNull(db.mails().byId(mail))
        server.fault = { null }
        server.accounts = listOf("A")
        assertEquals(SyncOutcome.DONE, sync.syncAccount("B"))
        assertNull(db.mails().byId(mail))
        assertEquals(listOf("A"), accounts())
    }

    @Test
    fun `Ein abgeschaltetes Konto steht in keiner Liste und verschwindet, wenn es am Server gelöscht wird`() = runBlocking {
        sync.syncAll()
        val old = db.accounts().everyone().single { it.id == "B" }
        db.accounts().upsert(listOf(old.copy(disabled = true)))
        assertEquals(setOf("A"), db.folders().observeAll().first().map { it.accountId }.toSet())
        assertEquals(listOf("A"), db.accounts().observeSync().first().map { it.accountId })
        server.accounts = listOf("A")
        assertEquals(SyncOutcome.DONE, sync.syncAll())
        assertEquals(listOf("A"), db.accounts().everyone().map { it.id })
    }

    @Test
    fun `Mit einem Konto gehen auch seine Wörter aus der Suche`() = runBlocking {
        sync.syncAll()
        val id = db.mails().byMessageId("B", "m1").single().id
        MailRepository(db).storeBody(id, "<p>x</p>", "wort", emptyList(), 1)
        suspend fun indexed(table: String) = db.useReaderConnection { c -> c.usePrepared("SELECT COUNT(*) FROM $table WHERE rowid = $id") { it.step(); it.getLong(0) } }
        val tables = listOf("mail_head_fts", "mail_start_fts", "mail_text_fts")
        assertEquals(listOf(1L, 1L, 1L), tables.map { indexed(it) })
        server.accounts = listOf("A")
        sync.syncAccount("B")
        assertEquals(listOf(0L, 0L, 0L), tables.map { indexed(it) })
    }

    @Test
    fun `Nach geänderten Betreffregeln kommen alle Zeilen einmal neu`() = runBlocking {
        server.accounts = listOf("A")
        sync.syncAll()
        // Der Server kürzt den Betreff beim Ausliefern und meldet dafür keine Änderung.
        server.mails["INBOX" to 1] = Row("INBOX", 1, "m1", "Kurz")
        sync.syncAll()
        assertEquals("Eins", db.mails().byId(db.mails().byMessageId("A", "m1").single().id)!!.subject)
        server.subjectRules = """[{"find":"x"}]"""
        sync.syncAll()
        assertEquals("Kurz", db.mails().byId(db.mails().byMessageId("A", "m1").single().id)!!.subject)
        server.requests.clear()
        sync.syncAll()
        assertFalse(server.requests.any { "rows" in it })
    }

    @Test
    fun `Volles Handy beendet den Abgleich, nicht die App`() = runBlocking {
        sync.syncAll()
        limitSpace(db)
        for (i in 2..400) server.put(Row("INBOX", i, "m$i", "Betreff ".repeat(30)))
        assertEquals(SyncOutcome.FULL, sync.syncAll())
        assertTrue(sync.storageFull.value)
        assertEquals("Eins", db.mails().byId(db.mails().byMessageId("A", "m1").single().id)!!.subject)
        db.useWriterConnection { c -> c.usePrepared("PRAGMA max_page_count = 1000000") { it.step() } }
        assertEquals(SyncOutcome.DONE, sync.syncAll())
        assertFalse(sync.storageFull.value)
    }

    @Test
    fun `Ohne Antwort bleibt alles, wie es war`() = runBlocking {
        sync.syncAll()
        for (broken in listOf(FakeServer.HANG_UP, MockResponse(code = 502, body = "Proxy"), MockResponse(code = 200, body = "<html>Hotel</html>"), MockResponse(code = 401), MockResponse(code = 404, body = "{}"))) {
            server.fault = { broken }
            assertTrue(sync.syncAll() != SyncOutcome.DONE)
            assertEquals(listOf("A", "B"), accounts())
            assertEquals(1, db.mails().byMessageId("A", "m1").size)
        }
    }

    @Test
    fun `Eine ungültige Sitzung löscht nichts und lässt sich erneuern`() = runBlocking {
        val sessions = SessionStore(context)
        val link = ServerLink(sessions)
        sessions.save(Session(server.web.url("/").toString(), "demo", listOf("hmelj_session=alt; path=/")))
        val all = MailSync(db, link::client)
        assertEquals(SyncOutcome.DONE, all.syncAll())
        server.fault = { MockResponse(code = 401) }
        assertEquals(SyncOutcome.SIGNED_OUT, all.syncAll())
        assertTrue(sessions.session.value!!.expired)
        assertNull(link.client())
        assertEquals(listOf("A", "B"), accounts())
        // Auch nach einem Neustart weiß die App noch, bei wem sie war.
        assertEquals("demo", SessionStore(context).session.value!!.username)
        server.fault = { null }
        link.reset()
        sessions.save(sessions.session.value!!.copy(expired = false))
        assertEquals(SyncOutcome.DONE, all.syncAll())
        assertNull(link.offlineSince.value)
        server.fault = { FakeServer.HANG_UP }
        all.syncAll()
        assertNotNull(link.offlineSince.value)
    }

    @Test
    fun `Abmelden löscht alles, auch wenn die App dabei beendet wird`() {
        val left = listOf("databases/mail.db", "files/anhaenge/1/0", "shared_prefs/sitzung.xml", "cache/x").map { File(context.dataDir, it) }
        left.forEach { it.parentFile!!.mkdirs(); it.writeText("privat") }
        LocalData.finishDeletion(context)
        assertTrue(left.all { it.exists() })
        LocalData.requestDeletion(context)
        // Hier endet der Prozess. Der nächste Start:
        LocalData.finishDeletion(context)
        assertFalse(left.any { it.exists() })
        left[0].parentFile!!.mkdirs()
        left[0].writeText("neu")
        LocalData.finishDeletion(context)
        assertTrue(left[0].exists())
    }

    private fun folder(path: String, use: String? = null) = FolderEntity(accountId = "A", path = path, name = path, parentPath = null, role = null, specialUse = use)

    @Test
    fun `Ordnerarten nach der Einstellung des Kontos, sonst nach dem Mailserver`() {
        val folders = listOf(folder("INBOX"), folder("Sent", "\\Sent"), folder("Gesendete"), folder("Archive", "\\Archive"), folder("Junk", "\\Junk"))
        val roles = assignRoles("""{"${FolderRole.SENT}":"Gesendete","${FolderRole.ARCHIVE}":"","${FolderRole.SPAM}":"Gibt es nicht"}""", folders)
        assertEquals(mapOf("INBOX" to FolderRole.INBOX, "Gesendete" to FolderRole.SENT, "Junk" to FolderRole.SPAM), roles)
        assertEquals("Gesendet", folderName("Sent Items", "Sent Items", "\\Sent"))
        assertEquals("Post raus", folderName("Post raus", "Post raus", "\\Sent"))
    }

    @Test
    fun `Nicht archiviert lässt weg, was auch im Archiv liegt`() = runBlocking {
        server.accounts = listOf("A")
        server.folder("Alle", specialUse = "\\All")
        server.folder("Archiv", rows = "none", specialUse = "\\Archive")
        server.put(Row("Alle", 10, "nur-alle", "Offen"))
        server.put(Row("Alle", 11, "archiviert", "Erledigt", labels = listOf("Archiv")))
        db.accounts().upsert(listOf(AccountEntity("A", "A", "a@post.example", 0, 0, AccountKind.GMAIL)))
        AccountSync(db, { client }).sync("A")
        val folders = db.folders().ofAccount("A").associateBy { it.path }
        val all = listOf(ListFolder("A", folders.getValue("Alle").id))
        suspend fun subjects(spec: MailListSpec) = MailRepository(db).page(spec, key = null, limit = 50, newer = false).map { it.subject }.toSet()
        assertEquals(setOf("Offen", "Erledigt"), subjects(MailListSpec(all, emptySet())))
        assertEquals(setOf("Offen"), subjects(MailListSpec(all, setOf(ListFilter.UNARCHIVED), archive = listOf(folders.getValue("Archiv").id))))
    }
}
