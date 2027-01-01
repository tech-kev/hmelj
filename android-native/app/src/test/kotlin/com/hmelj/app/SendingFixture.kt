package com.hmelj.app

import android.app.Application
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.FakeSending.Companion.text
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.MailSender
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.SyncOutcome
import java.util.UUID
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.jsonArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** Schreiben und Senden gegen den nachgestellten Server, mit einer Uhr, die nur der Test stellt. */
@RunWith(RobolectricTestRunner::class)
abstract class SendingFixture {
    protected val context = ApplicationProvider.getApplicationContext<Application>()
    protected val server = FakeServer()
    protected var clock = 1_800_000_000_000L
    protected val sending = FakeSending(server) { clock }
    protected val db = HmeljDatabase.inMemory(context)
    protected val dao get() = db.drafts()
    protected val files = DraftFiles(context)
    protected lateinit var client: ServerClient
    protected lateinit var sync: MailSync
    protected lateinit var drafts: Drafts
    protected lateinit var content: ContentLoader
    protected lateinit var sender: MailSender
    protected var signedIn = true

    @Before
    fun setUp() = runBlocking {
        server.folder("INBOX")
        server.folder("Trash", specialUse = "\\Trash")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient"))
        server.attachments["INBOX" to 1] = ServerJson.parseToJsonElement("""[{"index":0,"filename":"Plan.txt","contentType":"text/plain","size":12}]""").jsonArray
        server.web.start()
        client = ServerClient(server.web.url("/"))
        db.accounts().putDocument(ServerDocumentEntity(Drafts.IDENTITIES, ServerJson.encodeToString(ListSerializer(WireIdentity.serializer()), listOf(WireIdentity("i", "Alex", "alex@post.example", "K", default = true))), 0))
        restart()
        assertEquals(SyncOutcome.DONE, sync.syncAll())
    }

    /** Ein neuer Prozess: Nur Datenbank und Dateien bleiben. */
    protected fun restart() {
        sync = MailSync(db, { client })
        drafts = Drafts(db, files, { clock })
        content = ContentLoader(db, MailRepository(db), FileStore(context), { client }, { true }, { true })
        sender = MailSender(db, drafts, files, { client.takeIf { signedIn } }, content::loadNow, content::loadAttachment, now = { clock })
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    protected suspend fun write(subject: String, text: String = "Hallo"): Long {
        val id = drafts.blank("K", Prefill(to = "nora@post.example", subject = subject, text = text))
        drafts.open += id
        return id
    }

    protected suspend fun queue(id: Long, at: Long? = null, resend: String? = null) {
        assertEquals(1, dao.queue(id, UUID.randomUUID().toString(), at, clock, resend))
        drafts.open -= id
    }

    protected suspend fun change(id: Long, text: String) {
        clock += 1_000
        update(dao.byId(id)!!.copy(bodyHtml = "<div>$text</div>", updatedAt = clock))
    }

    protected suspend fun update(draft: DraftEntity) = dao.saveContent(
        com.hmelj.app.data.db.DraftContent(
            draft.id, draft.accountId, draft.identityId, draft.fromAddress, draft.fromName, draft.recipientsTo, draft.recipientsCc, draft.recipientsBcc, draft.subject, draft.bodyHtml, draft.bodyStyle,
            draft.signatureHtml, draft.signatureId, draft.quoteHtml, draft.quoteAbove, draft.priority, draft.requestReceipt, draft.followUpDays, draft.updatedAt,
        ),
    )

    /** Lässt die Zeit laufen, bis nichts mehr von selbst weitergeht. */
    protected suspend fun settle(rounds: Int = 30) = repeat(rounds) {
        clock += 1_000_000
        sending.tick()
        sender.drain()
        sync.syncAll()
    }

    protected fun count(subject: String) = sending.delivered.count { it == subject }
}
