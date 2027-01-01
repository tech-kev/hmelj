package com.hmelj.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.encodePath
import com.hmelj.app.data.session.SessionCookies
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.data.storage.OfflineStatusReader
import com.hmelj.app.login.SignIn
import com.hmelj.app.login.SignInResult
import com.hmelj.app.sync.AccountGate
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.Drained
import com.hmelj.app.sync.LoadOutcome
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.OutboxSender
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.ui.mail.MailDocument
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.putJsonArray
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Derselbe Abgleich gegen den richtigen Server mit erfundenen Postfächern. Läuft nur auf Wunsch:
 *
 *     node --openssl-legacy-provider scripts/dev-mock-ui.mjs --port 4712
 *     HMELJ_TESTSERVER=http://127.0.0.1:4712 ./gradlew testDebugUnitTest --tests '*RealServerTest'
 *
 * Der Test ändert dort Mails, also nie gegen einen Server mit echten.
 */
@RunWith(RobolectricTestRunner::class)
class RealServerTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val db = HmeljDatabase.inMemory(context)

    @After
    fun tearDown() = db.close()

    @Test
    fun `Anmelden, alles holen, Änderungen verfolgen, Texte und Anhänge laden`() = runBlocking {
        val address = System.getenv("HMELJ_TESTSERVER").orEmpty()
        assumeTrue("HMELJ_TESTSERVER ist nicht gesetzt", address.isNotEmpty())
        val session = (SignIn().withPassword("$address/".toHttpUrl(), "demo", "demo-passwort") as SignInResult.Done).session
        val base = session.server.toHttpUrl()
        val client = ServerClient(base, SessionCookies(base, session.cookies))
        val sync = MailSync(db, { client })

        assertEquals(SyncOutcome.DONE, sync.syncAll())
        val account = db.accounts().all().first()
        suspend fun folder(path: String) = db.folders().ofAccount(account.id).single { it.path == path }
        suspend fun onPhone(path: String) = db.mails().addressesIn(folder(path).id).mapNotNull { it.uid?.toInt() }.toSet()
        suspend fun onServer(path: String): Set<Int> {
            val list = client.get("api/messages/${encodePath(path)}?account=${account.id}&pageSize=100", JsonObject.serializer()) as ServerResult.Success
            return list.value.getValue("messages").jsonArray.map { it.jsonObject.getValue("uid").jsonPrimitive.int }.toSet()
        }
        for (path in listOf("INBOX", "INBOX/Newsletter", "Archive", "INBOX/Reisen/Südtirol", "Trash")) assertEquals(path, onServer(path), onPhone(path))

        // Einmal gelesen und zurück, einmal verschoben und zurück.
        suspend fun change(path: String, body: JsonObject) =
            assertTrue(client.post("api/messages/$path?account=${account.id}", body, JsonObject.serializer(), JsonObject.serializer()) is ServerResult.Success)
        val uid = onServer("INBOX").max()
        suspend fun seen() = db.mails().byId(db.mails().addressByUid(folder("INBOX").id, "$uid")!!.mailId)!!.seen
        val before = seen()
        for (now in listOf(!before, before)) {
            change("INBOX/flags", buildJsonObject {
                putJsonArray("uids") { add(JsonPrimitive(uid)) }
                putJsonArray(if (now) "add" else "remove") { add(JsonPrimitive("\\Seen")) }
            })
            assertEquals(SyncOutcome.DONE, sync.syncAccount(account.id))
            assertEquals(now, seen())
        }
        val mail = db.mails().addressByUid(folder("INBOX").id, "$uid")!!.mailId
        val moved = onServer("Archive")
        change("INBOX/move", buildJsonObject { putJsonArray("uids") { add(JsonPrimitive(uid)) }; put("target", JsonPrimitive("Archive")) })
        assertEquals(SyncOutcome.DONE, sync.syncAccount(account.id))
        assertEquals(onServer("INBOX"), onPhone("INBOX"))
        val there = (onServer("Archive") - moved).single()
        assertEquals("Dieselbe Mail, nur woanders", mail, db.mails().addressByUid(folder("Archive").id, "$there")!!.mailId)
        change("Archive/move", buildJsonObject { putJsonArray("uids") { add(JsonPrimitive(there)) }; put("target", JsonPrimitive("INBOX")) })
        assertEquals(SyncOutcome.DONE, sync.syncAccount(account.id))
        assertEquals(onServer("INBOX"), onPhone("INBOX"))

        sort(client, sync, account.id)

        val files = FileStore(context)
        val loader = ContentLoader(db, MailRepository(db), files, { client }, { true }, { true })
        assertEquals(LoadOutcome.DONE, loader.loadAll())
        val status = OfflineStatusReader(db, files).read()
        assertEquals(0, status.missing)
        assertTrue(status.total > 10 && status.stored == status.total)
        // Bilder aus dem Netz sind gekennzeichnet und gezählt, nicht schon entfernt oder freigegeben.
        val newsletter = db.mails().addressesIn(folder("INBOX").id).map { db.mails().body(it.mailId)!! to MailRepository(db).body(it.mailId).first()!! }
        val marked = newsletter.filter { (_, html) -> MailDocument.REMOTE in html }
        assertTrue(marked.isNotEmpty() && marked.all { (body, _) -> body.blockedRemote > 0 })
        assertTrue(files.target(mail, 0).parentFile!!.parentFile!!.listFiles()!!.isNotEmpty())
    }

    /** Jede Aktion aus dem Ausgang und wieder zurück. Danach stehen Handy und Server gleich und wie zuvor. */
    private suspend fun sort(client: ServerClient, sync: MailSync, accountId: String) {
        val gate = AccountGate()
        val sender = OutboxSender(db, { client }, gate, sync::syncAccount, { sync.syncAccount(it) })
        val actions = MailActions(db, jobOf = { sender.jobs[it] })
        suspend fun folders() = db.folders().ofAccount(accountId)
        suspend fun phone() = folders().filter { it.role != null }.associate { folder -> folder.path to db.mails().addressesIn(folder.id).mapNotNull { it.uid }.toSet() }
        suspend fun server() = phone().keys.associateWith { path ->
            val list = client.get("api/messages/${encodePath(path)}?account=$accountId&pageSize=500", JsonObject.serializer()) as ServerResult.Success
            list.value.getValue("messages").jsonArray.map { it.jsonObject.getValue("uid").jsonPrimitive.content }.toSet()
        }
        suspend fun settle(hint: String) {
            assertEquals(hint, Drained.EMPTY, sender.drain().state)
            assertEquals(hint, SyncOutcome.DONE, sync.syncAccount(accountId))
            assertTrue("$hint: ${db.outbox().observeOpen().first()}", db.outbox().observeOpen().first().isEmpty())
            assertEquals(hint, server(), phone())
        }
        val inbox = folders().single { it.role == FolderRole.INBOX }
        val target = folders().first { it.role == null }
        suspend fun inInbox() = actions.allIn(listOf(inbox.id)).toSet()
        for (doing in listOf(Doing.ARCHIVE, Doing.DELETE, Doing.SPAM, Doing.MOVE, Doing.SNOOZE, Doing.READ, Doing.STAR)) {
            val before = inInbox()
            val some = before.filter { id -> db.mails().byId(id)!!.let { !it.seen && !it.flagged } }.take(2)
            assertEquals("Genug Mails für $doing", 2, some.size)
            val receipt = actions.perform(doing, some, listOf(inbox.id), target.id, System.currentTimeMillis() + 86_400_000).receipt!!
            settle("$doing")
            if (!doing.onlyMarks) assertEquals("$doing", before - some.toSet(), inInbox())
            actions.undo(receipt)
            settle("$doing zurück")
            assertEquals("$doing zurück", before, inInbox())
            assertTrue("$doing zurück", some.all { id -> db.mails().byId(id)!!.let { !it.seen && !it.flagged } })
        }
    }
}
