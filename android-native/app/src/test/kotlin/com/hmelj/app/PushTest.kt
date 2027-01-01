package com.hmelj.app

import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.service.notification.StatusBarNotification
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OutboxEntity
import com.hmelj.app.data.db.OutboxTargetEntity
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.data.storage.LocalData
import com.hmelj.app.push.Awake
import com.hmelj.app.push.NoticeKind
import com.hmelj.app.push.NoticeMail
import com.hmelj.app.push.Notices
import com.hmelj.app.push.Notifier
import com.hmelj.app.push.press
import com.hmelj.app.push.OpenRequest
import com.hmelj.app.push.PushEvents
import com.hmelj.app.push.PushPayload
import com.hmelj.app.push.PushPrefs
import com.hmelj.app.sync.AccountSync
import com.hmelj.app.ui.settings.mutedFolders
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

/** Was aus den Meldungen des Servers in der Benachrichtigungsleiste wird. */
@RunWith(RobolectricTestRunner::class)
class PushTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val server = FakeServer()
    private val db = HmeljDatabase.inMemory(context)
    private val prefs = PushPrefs(context)
    private val notifier = Notifier(context, db, prefs) { "https://post.example/mail/" }
    private val client by lazy { ServerClient(server.web.url("/")) }

    private class Recorder : Notices {
        val shown = ArrayList<Pair<PushPayload, Boolean>>()
        val counts = ArrayList<Int>()
        var visible = true

        override suspend fun show(payload: PushPayload, mail: NoticeMail?, quiet: Boolean) = visible.also { shown += payload to quiet }

        override fun count(unread: Int) {
            counts += unread
        }
    }

    private val recorder = Recorder()
    private var clock = 1_000_000L
    private var found: NoticeMail? = null
    private val answers = ArrayList<String?>()
    private val wakeLock = context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "test:push")
    private val awake = Awake(wakeLock)
    private val events = PushEvents(prefs, recorder, { found }, { answers += it }, awake, { clock })

    @Before
    fun setUp() = runBlocking {
        server.web.start()
        db.accounts().upsert(listOf(AccountEntity("K", "Privat", "k@post.example", 0, 0, AccountKind.IMAP), AccountEntity("L", "Arbeit", "l@post.example", 0, 1, AccountKind.IMAP)))
        server.folder("INBOX", specialUse = "\\Inbox")
        server.put(FakeServer.Row("INBOX", 7, "m7", "Betreff sieben", seen = false))
        server.put(FakeServer.Row("INBOX", 8, "m8", "Betreff acht", seen = false))
        AccountSync(db, { client }).sync("K")
        Unit
    }

    @After
    fun tearDown() {
        db.close()
        server.web.close()
    }

    private fun json(text: String) = ServerJson.parseToJsonElement(text).jsonObject

    private fun mail(uid: Int, extra: String = "", account: String = "K") =
        json("""{"title":"Nora Winter — Privat","body":"Hallo\nBis morgen","tag":"t$uid","data":{"accountId":"$account","folder":"INBOX","uid":$uid}$extra}""")

    private fun visible(): List<StatusBarNotification> = manager.activeNotifications.toList()

    private fun mails() = visible().filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 && it.tag != null }

    private fun summary() = visible().singleOrNull { it.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0 }

    private fun StatusBarNotification.text(name: String) = notification.extras.getCharSequence(name)?.toString()

    /** Mit App-Sperre oder ohne „Betreff und Vorschau zeigen“. */
    private val hiding = Notifier(context, db, prefs, { true }) { "https://post.example/mail/" }

    @Test
    fun `Mit Sperre steht nur das Konto da, auch bei dem, was schon zu sehen war`() = runBlocking {
        show(7)
        assertEquals("Nora Winter", mails().single().text(Notification.EXTRA_TITLE))
        notifier.hideShown()
        hiding.show(PushPayload.parse(mail(8)), NoticeMail(db.mails().idAt("K", "INBOX", "8")!!, "Nora Winter", "Hallo", "Bis morgen", false), false)
        assertEquals(2, mails().size)
        for (one in mails()) {
            assertEquals("Neue Mail in Privat", one.text(Notification.EXTRA_TITLE))
            val everything = one.notification.extras.keySet().map { one.notification.extras.get(it).toString() } + one.notification.publicVersion?.extras.toString()
            for (secret in listOf("Nora", "Hallo", "Bis morgen", "Betreff")) assertTrue("$secret in $everything", everything.none { secret in it })
            assertTrue("Löschen fehlt", one.notification.actions.orEmpty().none { it.title == "Löschen" })
            assertTrue("Gelesen bleibt", one.notification.actions.orEmpty().any { it.title == "Gelesen" })
        }
    }

    private suspend fun show(uid: Int, mail: Boolean = true) {
        val id = db.mails().idAt("K", "INBOX", "$uid")
        notifier.show(PushPayload.parse(mail(uid)), if (mail) NoticeMail(id!!, "Nora Winter", "Hallo", "Bis morgen", false) else null, false)
    }

    // Reihenfolge und Wiederholung

    @Test
    fun `Jede Meldung kommt nur einmal, auch nach einem Neustart`() = runBlocking {
        events.handle("notify", 5, mail(7))
        events.handle("notify", 5, mail(7))
        assertEquals(1, recorder.shown.size)
        val again = PushEvents(PushPrefs(context), recorder, { null }, {}, awake, { clock })
        assertEquals(5L, again.since)
        again.take(json("""{"cursor":6,"unreadTotal":2,"events":[{"seq":5,"payload":${mail(7)}},{"seq":6,"payload":${mail(8)}}]}"""))
        assertEquals(listOf("7", "8"), recorder.shown.map { it.first.uid })
        assertEquals(6L, again.since)
        assertEquals(2, recorder.counts.last())
    }

    @Test
    fun `Beim ersten Mal zählt der Stand des Servers, danach der eigene`() = runBlocking {
        assertNull(events.since)
        events.handle("hello", 0, json("""{"cursor":40,"unreadTotal":3}"""))
        assertEquals(40L, events.since)
        events.handle("hello", 0, json("""{"cursor":90,"unreadTotal":3}"""))
        assertEquals(40L, events.since)
        // Der Server hat einen neuen Verlauf angefangen: Er gilt, sonst käme nie wieder etwas an.
        events.handle("cursor", 0, json("""{"cursor":2}"""))
        events.handle("notify", 3, mail(7))
        assertEquals(1, recorder.shown.size)
    }

    @Test
    fun `Nachgereichtes klingelt nur einmal`() = runBlocking {
        val late = ""","catchUp":true"""
        events.handle("notify", 1, mail(1, late))
        events.handle("notify", 2, mail(2, late))
        clock += 5_000
        events.handle("notify", 3, mail(3, late))
        assertEquals(listOf(false, true, false), recorder.shown.map { it.second })
    }

    @Test
    fun `Nur die Zahl, stumme Konten und schon Gelesenes zeigen nichts`() = runBlocking {
        events.handle("notify", 1, json("""{"badgeOnly":true,"unreadTotal":4}"""))
        prefs.setSilent("L", true)
        events.handle("notify", 2, mail(1, ""","unreadTotal":5""", account = "L"))
        found = NoticeMail(1, "Nora", "Hallo", "", seen = true)
        events.handle("notify", 3, mail(7))
        assertTrue(recorder.shown.isEmpty())
        assertEquals(listOf(4, 5), recorder.counts)
        assertEquals(3L, events.since)
        // Eine zurückgekehrte darf gelesen sein.
        events.handle("notify", 4, json("""{"title":"Betreff","tag":"s","data":{"accountId":"K","folder":"INBOX","uid":7,"kind":"snooze"}}"""))
        assertEquals(NoticeKind.RETURNED, recorder.shown.single().first.kind)
    }

    @Test
    fun `Nicht gesendet wird gemeldet, auch wenn der Entwurf als gelesen gilt und das Konto stumm ist`() = runBlocking {
        found = NoticeMail(1, "Ich", "Angebot", "", seen = true)
        prefs.setSilent("K", true)
        // So kennt es der Server bis 1.18.0, danach nennt er die Art.
        events.handle("notify", 1, json("""{"title":"Nicht gesendet","body":"Angebot — x","tag":"hmelj-send-fail-1","data":{"accountId":"K","folder":"Drafts","uid":7}}"""))
        events.handle("notify", 2, json("""{"title":"Nicht gesendet","body":"Angebot — x","tag":"s","notice":"send-failed","data":{"accountId":"K","folder":"Drafts","uid":7}}"""))
        events.handle("notify", 3, json("""{"title":"Neuigkeit","body":"Text","tag":"n","notice":"gibt-es-noch-nicht","data":{"accountId":"K","folder":"INBOX","uid":7}}"""))
        assertEquals(listOf(NoticeKind.SEND_FAILED, NoticeKind.SEND_FAILED, NoticeKind.OTHER), recorder.shown.map { it.first.kind })
        // In der Leiste steht der Text des Servers, und der Abgleich nimmt sie nicht weg.
        notifier.show(recorder.shown[1].first, null, false)
        notifier.removeDone()
        assertEquals("Nicht gesendet", mails().single().text(Notification.EXTRA_TITLE))
        assertNull(summary())
    }

    @Test
    fun `Die Art aus dem Vertrag zählt vor allem anderen`() {
        val expected = mapOf(
            "mail" to NoticeKind.MAIL, "more" to NoticeKind.MORE, "returned" to NoticeKind.RETURNED, "return-failed" to NoticeKind.SNOOZE_FAILED,
            "send-failed" to NoticeKind.SEND_FAILED, "scheduled-failed" to NoticeKind.SCHEDULED, "calendar" to NoticeKind.CALENDAR,
            "followup" to NoticeKind.FOLLOW_UP, "test" to NoticeKind.TEST, "neu" to NoticeKind.OTHER,
        )
        for ((notice, kind) in expected) {
            assertEquals(notice, kind, PushPayload.parse(json("""{"notice":"$notice","tag":"hmelj-x","data":{"accountId":"K","folder":"INBOX","uid":7}}""")).kind)
        }
    }

    @Test
    fun `Nach einer Pause kommt auch an, was älter ist als die Zusammenfassung`() = runBlocking {
        prefs.cursor = 1
        val more = """{"title":"Hmelj","body":"3 weitere neue Mails","tag":"hmelj-catchup","catchUp":true,"data":{}}"""
        val failed = """{"title":"Geplante Nachricht fehlgeschlagen","body":"x","tag":"hmelj-sched-fail-1","catchUp":true,"data":{}}"""
        // Die Reihenfolge eines Servers bis 1.18.0: Die Zusammenfassung trägt die Nummer der letzten ausgelassenen Mail.
        events.take(json("""{"cursor":9,"events":[{"seq":7,"payload":$more},{"seq":4,"payload":$failed},{"seq":8,"payload":${mail(8)}}]}"""))
        assertEquals(listOf(NoticeKind.MORE, NoticeKind.SCHEDULED, NoticeKind.MAIL), recorder.shown.map { it.first.kind })
        assertEquals(9L, prefs.cursor)
        recorder.shown.clear()
        prefs.cursor = 1
        for ((id, payload) in listOf(7L to more, 4L to failed)) events.handle("notify", id, json(payload))
        assertEquals(2, recorder.shown.size)
    }

    @Test
    fun `Nach der Verarbeitung darf das Handy sofort wieder schlafen`() {
        events.stayAwake()
        events.stayAwake()
        events.mayRest()
        assertTrue(wakeLock.isHeld)
        events.mayRest()
        assertFalse(wakeLock.isHeld)
    }

    @Test
    fun `Meldet sich jemand anderes an, bleibt nichts vom vorigen`() {
        val device = DevicePrefs(context)
        device.addSearch("kündigung")
        prefs.setSilent("K", true)
        prefs.cursor = 40
        device.forgetUser()
        prefs.forgetUser()
        for (again in listOf(prefs, PushPrefs(context))) {
            assertTrue(again.silent.value.isEmpty())
            assertNull(again.cursor)
        }
        assertTrue(device.recentSearches.value.isEmpty() && DevicePrefs(context).recentSearches.value.isEmpty())
    }

    @Test
    fun `Der Server erfährt nur von dem, was zu sehen war`() = runBlocking {
        recorder.visible = false
        events.handle("notify", 1, json("""{"title":"Test","test":true,"testId":"x"}"""))
        assertTrue(answers.isEmpty())
        recorder.visible = true
        events.handle("notify", 2, json("""{"title":"Test","test":true,"testId":"y"}"""))
        events.handle("notify", 3, mail(7))
        assertEquals(listOf<String?>("y"), answers)
        clock += 61_000
        events.handle("notify", 4, mail(8))
        assertEquals(listOf("y", null), answers)
    }

    @Test
    fun `Unerwartete Felder schaden nicht`() = runBlocking {
        events.handle("notify", 1, json("""{"title":{"a":1},"body":null,"data":[],"unreadTotal":"viele","sentAt":true}"""))
        events.handle("notify", 2, json("""{}"""))
        events.handle("unbekannt", 3, json("""{}"""))
        events.take(json("""{"events":[1,{"seq":"x"}],"cursor":null}"""))
        assertEquals(listOf(NoticeKind.OTHER, NoticeKind.OTHER), recorder.shown.map { it.first.kind })
        assertTrue(recorder.counts.isEmpty())
    }

    // In der Leiste

    @Test
    fun `Absender, Betreff, Vorschau und Konto, ein Kanal je Konto`() = runBlocking {
        show(7)
        val shown = mails().single()
        assertEquals("Nora Winter", shown.text(Notification.EXTRA_TITLE))
        assertEquals("Hallo", shown.text(Notification.EXTRA_TEXT))
        assertEquals("Hallo\nBis morgen", shown.text(Notification.EXTRA_BIG_TEXT))
        assertEquals("Privat", shown.text(Notification.EXTRA_SUB_TEXT))
        assertEquals(setOf("Privat", "Arbeit"), manager.notificationChannels.filter { it.id.startsWith("konto/") }.map { it.name.toString() }.toSet())
        // Ohne die Mail auf dem Handy zählt, was der Server schickt. Den Kontonamen gibt es nicht zweimal.
        show(8, mail = false)
        assertEquals("Nora Winter", mails().single { it.tag == "t8" }.text(Notification.EXTRA_TITLE))
        assertEquals("2 neue Mails", summary()?.text(Notification.EXTRA_TEXT))
    }

    @Test
    fun `Ohne Betreff und Vorschau steht nur das Konto da`() = runBlocking {
        prefs.setShowContent(false)
        show(7)
        val shown = mails().single()
        assertEquals("Neue Mail in Privat", shown.text(Notification.EXTRA_TITLE))
        assertFalse(listOf("Nora", "Hallo", "morgen").any { it in shown.notification.extras.toString() || it in shown.notification.toString() })
    }

    @Test
    fun `Ohne Betreff und Vorschau verraten ihn auch Fehlermeldungen nicht`() = runBlocking {
        prefs.setShowContent(false)
        for (tag in listOf("hmelj-sched-fail-1", "hmelj-snooze-fail-1", "etwas-neues")) {
            notifier.show(PushPayload.parse(json("""{"title":"Ging nicht","body":"Kündigung — x","tag":"$tag","data":{}}""")), null, false)
        }
        assertEquals(3, mails().size)
        assertTrue(mails().none { "Kündigung" in it.notification.extras.toString() })
        // Darin steht nichts aus einer Mail.
        manager.cancelAll()
        notifier.show(PushPayload.parse(json("""{"title":"hmelj","body":"Es klappt","testId":"x"}""")), null, false)
        assertEquals("Es klappt", mails().single().text(Notification.EXTRA_TEXT))
    }

    @Test
    fun `Eine zurückgekehrte Mail wird gemeldet, bis sie nicht mehr dort liegt`() = runBlocking {
        val id = db.mails().idAt("K", "INBOX", "7")!!
        notifier.show(PushPayload.parse(json("""{"title":"B","tag":"s","data":{"accountId":"K","folder":"INBOX","uid":7,"kind":"snooze"}}""")), NoticeMail(id, "Nora", "B", "", true), false)
        notifier.removeDone()
        assertEquals(1, mails().size)
        server.remove("INBOX", 7)
        AccountSync(db, { client }).sync("K")
        notifier.removeDone()
        assertTrue(mails().isEmpty())
    }

    @Test
    fun `Am Schreibtisch Gelesenes und Gelöschtes verschwindet, am Ende auch der Gruppenkopf`() = runBlocking {
        show(7)
        show(8, mail = false)
        notifier.removeDone()
        assertEquals(2, mails().size)
        server.put(FakeServer.Row("INBOX", 7, "m7", "Betreff sieben", seen = true))
        AccountSync(db, { client }).sync("K")
        notifier.removeDone()
        assertEquals(listOf("t8"), mails().map { it.tag })
        assertEquals("1 neue Mail", summary()?.text(Notification.EXTRA_TEXT))
        server.remove("INBOX", 8)
        AccountSync(db, { client }).sync("K")
        // Ohne Kennung der Mail lässt sich nicht sagen, ob sie nur noch nicht da ist: Sie bleibt, bis der Nutzer sie wegwischt.
        notifier.removeDone()
        assertEquals(1, mails().size)
        manager.cancelAll()
        server.put(FakeServer.Row("INBOX", 9, "m9", "Neun", seen = false))
        AccountSync(db, { client }).sync("K")
        show(9)
        server.remove("INBOX", 9)
        AccountSync(db, { client }).sync("K")
        notifier.removeDone()
        assertTrue(visible().isEmpty())
    }

    @Test
    fun `Eine eigene Aktion im Ausgang zählt schon`() = runBlocking {
        show(7)
        show(8)
        val ids = listOf("7", "8").map { db.mails().idAt("K", "INBOX", it)!! }
        val inbox = db.folders().ofAccount("K").single().id
        db.outbox().enqueue(OutboxEntity(operationId = "a", accountId = "K", kind = "seen", payload = "{}", createdAt = 0), listOf(OutboxTargetEntity(0, ids[0], seen = true)))
        notifier.removeDone()
        assertEquals(listOf("t8"), mails().map { it.tag })
        val archive = db.folders().insert(FolderEntity(accountId = "K", path = "Archiv", name = "Archiv", parentPath = null, role = null))
        db.outbox().enqueue(
            OutboxEntity(operationId = "b", accountId = "K", kind = "move", payload = "{}", createdAt = 0), listOf(OutboxTargetEntity(0, ids[1], fromFolderId = inbox, toFolderId = archive)),
        )
        notifier.removeDone()
        assertTrue(mails().isEmpty())
    }

    private fun StatusBarNotification.buttons() = notification.actions.orEmpty().map { it.title.toString() }

    private suspend fun StatusBarNotification.press(label: String) {
        val intent = shadowOf(notification.actions.single { it.title == label }.actionIntent).savedIntent
        MailActions(db).press(db, Notifier.pressOf(intent)!!)
        notifier.handled(tag)
    }

    private suspend fun withTargets() {
        server.folder("Archiv", specialUse = "\\Archive")
        server.folder("Papierkorb", specialUse = "\\Trash")
        AccountSync(db, { client }).sync("K")
    }

    @Test
    fun `Die Knöpfe tragen ihre Aktion ein und nehmen nur diese Benachrichtigung weg`() = runBlocking {
        show(7)
        assertEquals("Ohne Archiv und Papierkorb", listOf("Gelesen"), mails().single().buttons())
        withTargets()
        show(7)
        show(8)
        assertEquals(listOf("Archivieren", "Gelesen", "Löschen"), mails().first { it.tag == "t7" }.buttons())
        mails().first { it.tag == "t7" }.press("Archivieren")
        assertEquals(listOf("t8"), mails().map { it.tag })
        assertEquals("1 neue Mail", summary()?.text(Notification.EXTRA_TEXT))
        assertEquals("ARCHIVE", ActionPayload.of(db.outbox().nextReady(0)!!.payload).doing)
        mails().single().press("Löschen")
        assertTrue(visible().isEmpty())
        assertEquals(setOf("Archiv", "Papierkorb"), db.folders().ofAccount("K").filter { folder -> listOf("7", "8").any { uid ->
            folder.id in db.mails().visiblePlaces(listOf(db.mails().idAt("K", "INBOX", uid)!!)).map { it.folderId }
        } }.map { it.path }.toSet())
    }

    @Test
    fun `Ohne Vorschau fehlt Löschen, und eine noch unbekannte Mail lässt sich trotzdem abhaken`() = runBlocking {
        withTargets()
        prefs.setShowContent(false)
        notifier.show(PushPayload.parse(mail(99)), null, false)
        assertEquals(listOf("Archivieren", "Gelesen"), mails().single().buttons())
        mails().single().press("Gelesen")
        assertEquals("99", ActionPayload.of(db.outbox().nextReady(0)!!.payload).unknown!!.uid)
        assertTrue(mails().isEmpty())
    }

    @Test
    fun `Wer eine Mail öffnet, ist mit ihrer Benachrichtigung fertig`() = runBlocking {
        show(7)
        show(8)
        notifier.remove(db.mails().idAt("K", "INBOX", "7")!!)
        assertEquals(listOf("t8"), mails().map { it.tag })
    }

    @Test
    fun `Antippen öffnet die Mail, der Kalender öffnet den Browser`() = runBlocking {
        show(7)
        mails().single().notification.contentIntent.send()
        val opened = shadowOf(context as Application).nextStartedActivity
        assertEquals(OpenRequest(db.mails().idAt("K", "INBOX", "7"), "K", "INBOX", "7"), Notifier.requestOf(opened))
        assertNull(Notifier.requestOf(Intent(Intent.ACTION_MAIN)))
        manager.cancelAll()
        notifier.show(PushPayload.parse(json("""{"title":"Zahnarzt","body":"In 15 Minuten","tag":"c","kind":"calendar","data":{"calendarId":"x","uid":"y","start":1}}""")), null, false)
        mails().single().notification.contentIntent.send()
        val browser = shadowOf(context as Application).nextStartedActivity
        assertEquals("https://post.example/mail/#/all/~calendar", browser.dataString)
        assertEquals(Intent.ACTION_VIEW, browser.action)
    }

    @Test
    fun `Die Zahl hat ihre eigene stille Benachrichtigung und verschwindet bei null`() {
        notifier.count(12)
        val counter = visible().single().notification
        assertEquals(12, counter.number)
        assertEquals("12 ungelesene Mails", counter.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertTrue(manager.getNotificationChannel(counter.channelId).canShowBadge())
        notifier.count(0)
        assertTrue(visible().isEmpty())
    }

    @Test
    fun `Abmelden räumt Leiste und Kontokanäle auf`() = runBlocking {
        show(7)
        notifier.count(3)
        Notifier.forgetEverything(context)
        assertTrue(visible().isEmpty())
        assertTrue(manager.notificationChannels.none { it.id.startsWith("konto/") })
    }

    @Test
    fun `Eine Meldung, die beim Abmelden noch ankam, räumt der nächste Start weg`() = runBlocking {
        LocalData.requestDeletion(context)
        show(7)
        LocalData.finishDeletion(context)
        assertTrue(visible().isEmpty())
        assertTrue(manager.notificationChannels.none { it.id.startsWith("konto/") })
    }

    @Test
    fun `Stumme Ordner, solange sie es sind`() {
        val accounts = listOf(AccountEntity("K", "Privat", "k@post.example", 0, 0, AccountKind.IMAP))
        val folders = listOf(FolderEntity(accountId = "K", path = "INBOX/Shop", name = "Shop", parentPath = "INBOX", role = null))
        val muted = mutedFolders("""{"K":{"INBOX/Shop":2000,"Alt":500,"Weg":3000},"X":{"INBOX":9000}}""", accounts, folders, 1000)
        assertEquals(listOf("Shop" to 2000L, "Weg" to 3000L), muted.map { it.name to it.until })
        assertTrue(mutedFolders(null, accounts, folders, 0).isEmpty())
    }
}
