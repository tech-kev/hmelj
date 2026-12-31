package com.hmelj.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.FakeServer.Row
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OfflineScope
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.data.storage.OfflineStatusReader
import com.hmelj.app.sync.AccountSync
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.LoadOutcome
import com.hmelj.app.sync.SyncOutcome
import java.io.File
import kotlin.time.Duration.Companion.days
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonArray
import mockwebserver3.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Texte und Anhänge aufs Handy laden, gegen einen nachgestellten Server. */
@RunWith(RobolectricTestRunner::class)
class ContentLoaderTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val server = FakeServer()
    private val db = HmeljDatabase.inMemory(context)
    private val mails = MailRepository(db)
    private val files = FileStore(context)
    private val client by lazy { ServerClient(server.web.url("/")) }
    private var free = Long.MAX_VALUE
    private var wifi = true
    private var wantsAll = true

    @Before
    fun setUp() = runBlocking {
        server.web.start()
        db.accounts().upsert(listOf(AccountEntity("K", "K", "k@post.example", 0, 0, AccountKind.IMAP)))
        server.folder("INBOX", specialUse = "\\Inbox")
        server.folder("Trash", specialUse = "\\Trash")
        server.folder("Archiv")
        // Die neueste Mail liegt im Papierkorb, die älteste im Posteingang.
        for (i in 1..3) server.put(Row("INBOX", i, "in$i", "Eingang $i", date = NOW - 400.days.inWholeMilliseconds + i))
        for (i in 1..3) server.put(Row("Archiv", i, "a$i", "Archiv $i", date = NOW - 20.days.inWholeMilliseconds + i))
        server.put(Row("Trash", 1, "t1", "Weg", date = NOW - 1))
        assertEquals(SyncOutcome.DONE, AccountSync(db, { client }, now = { NOW }).sync("K"))
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private fun loader() = ContentLoader(db, mails, files, { client }, { wifi }, { wantsAll }, { free }, { NOW })

    private suspend fun idOf(messageId: String) = db.mails().byMessageId("K", messageId).single().id

    private suspend fun status() = OfflineStatusReader(db, files) { NOW }.read()

    @Test
    fun `Posteingang zuerst, Papierkorb zuletzt, jeweils neueste zuerst`() = runBlocking {
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(listOf("INBOX" to 3, "INBOX" to 2, "INBOX" to 1, "Archiv" to 3, "Archiv" to 2, "Archiv" to 1, "Trash" to 1), server.bodies)
        assertEquals("<p>Text INBOX 2</p>", mails.body(idOf("in2")).first())
        assertEquals(0, status().missing)
        assertEquals(7, status().stored)
        // Was da ist, wird nicht noch einmal geholt.
        server.bodies.clear()
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertTrue(server.bodies.isEmpty())
    }

    @Test
    fun `Nach einem Abbruch an jeder Stelle geht es dort weiter`() = runBlocking {
        for (broken in listOf(FakeServer.HANG_UP, FakeServer.CUT_OFF, MockResponse(code = 502, body = "Proxy"))) {
            mails.removeBodies("K", Long.MAX_VALUE)
            server.requests.clear()
            var failures = 0
            server.fault = { n -> broken.takeIf { n % 2 == 1 }?.also { failures++ } }
            var rounds = 0
            while (loader().loadAll() != LoadOutcome.DONE) check(++rounds < 20) { "Nie fertig geworden" }
            assertTrue(failures > 0)
            assertEquals(0, status().missing)
        }
    }

    @Test
    fun `Ungültige Sitzung und voller Speicher halten an und löschen nichts`() = runBlocking {
        server.fault = { MockResponse(code = 401) }
        assertEquals(LoadOutcome.SIGNED_OUT, loader().loadAll())
        server.fault = { null }
        server.bodies.clear()
        free = ContentLoader.MIN_FREE_BYTES - 1
        assertEquals(LoadOutcome.FULL, loader().loadAll())
        assertTrue(server.bodies.isEmpty())
        assertEquals(7, status().missing)
        assertEquals(7, status().total)
    }

    @Test
    fun `Eine am Server verschwundene Mail hält die übrigen nicht auf`() = runBlocking {
        server.mails -= "INBOX" to 2
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(6, status().stored)
        assertNull(mails.body(idOf("in2")).first())
    }

    @Test
    fun `Ist nur der Mailserver weg, gilt kein Text als unladbar`() = runBlocking {
        server.fault = { MockResponse(code = 503, body = """{"error":"x","code":"try-again"}""") }
        repeat(6) { assertEquals(LoadOutcome.OFFLINE, loader().loadAll()) }
        server.fault = { null }
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(0, status().missing)
    }

    @Test
    fun `Umfang je Konto`() = runBlocking {
        db.accounts().setOfflineScope("K", OfflineScope.YEAR)
        assertEquals(4, status().total)
        loader().loadAll()
        assertEquals(setOf("Archiv", "Trash"), server.bodies.map { it.first }.toSet())
        assertEquals(0, status().missing)
    }

    @Test
    fun `Neue Mails kommen in jedem Netz mit Text, der Rest wartet auf die Zustimmung`() = runBlocking {
        wifi = false
        wantsAll = false
        loader().loadRecent()
        assertEquals(listOf("Trash" to 1), server.bodies)
        assertTrue(server.files.isEmpty())
    }

    private fun attach(folder: String, uid: Int, json: String) {
        server.attachments[folder to uid] = ServerJson.parseToJsonElement(json).jsonArray
    }

    @Test
    fun `Junge Anhänge von selbst, alte beim Antippen`() = runBlocking {
        val pdf = """[{"index":2,"filename":"a.pdf","contentType":"application/pdf","size":9}]"""
        attach("INBOX", 1, pdf)
        attach("Archiv", 1, pdf)
        assertEquals(LoadOutcome.DONE, loader().loadAll())
        assertEquals(listOf(listOf("Archiv", "1", "attachment", "2")), server.files)
        val old = idOf("in1")
        assertNull(db.mails().attachment(old, 2)!!.storedPath)
        assertEquals(LoadOutcome.DONE, loader().loadAttachment(old, 2))
        assertEquals("Inhalt von 2", File(db.mails().attachment(old, 2)!!.storedPath!!).readText())
        // Ein zweites Antippen findet die Datei vor.
        server.files.clear()
        loader().loadAttachment(old, 2)
        assertTrue(server.files.isEmpty())
    }

    @Test
    fun `Ein abgebrochener Anhang hinterlässt keine halbe Datei`() = runBlocking {
        attach("Archiv", 1, """[{"index":0,"filename":"a.pdf","contentType":"application/pdf","size":9}]""")
        val id = idOf("a1")
        assertEquals(LoadOutcome.DONE, loader().loadNow(id))
        server.fault = { FakeServer.CUT_OFF }
        assertEquals(LoadOutcome.OFFLINE, loader().loadAttachment(id, 0))
        assertNull(db.mails().attachment(id, 0)!!.storedPath)
        assertFalse(files.target(id, 0).exists())
        assertFalse(files.partial(id, 0).exists())
    }

    private companion object {
        const val NOW = 1_800_000_000_000L
    }
}
