package com.hmelj.app

import android.app.NotificationManager
import android.content.Intent
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import androidx.compose.ui.node.RootForTest
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.webkit.WebViewFeature
import androidx.work.Configuration
import androidx.work.WorkManager
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.session.Session
import com.hmelj.app.push.NoticeKind
import com.hmelj.app.push.NoticeMail
import com.hmelj.app.push.PushPayload
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ChangeBatch
import com.hmelj.app.sync.RemoteMail
import com.hmelj.app.ui.BrowserPage
import java.time.Duration
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

/** Ein Start aus dem Nichts über jede Benachrichtigung, online und offline, auch für ein anderes Konto als das erste. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(application = HmeljApplication::class, shadows = [EntryTest.NoWebViewFeatures::class], qualifiers = "de-w411dp-h891dp-420dpi")
class EntryTest {
    private val app = ApplicationProvider.getApplicationContext<HmeljApplication>()
    private val db get() = app.database
    private val server = FakeServer()

    @Before
    fun setUp() = runBlocking {
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().setExecutor { }.build())
        server.web.start()
        db.accounts().upsert(listOf(AccountEntity("K", "Privat", "k@post.example", 0, 0, AccountKind.IMAP), AccountEntity("L", "Arbeit", "l@post.example", 1, 0, AccountKind.IMAP)))
        for (account in listOf("K", "L")) {
            val inbox = FolderEntity(accountId = account, path = "INBOX", name = "INBOX", parentPath = null, role = null, specialUse = null, rows = FolderRows.COMPLETE, uidValidity = "1")
            val mails = (1..3).map { RemoteMail("INBOX", "$it", "$account$it", null, "Betreff $account$it", "Nora", "nora@post.example", "[]", 5L + it, size = 10) }
            ChangeApplier(db).apply(account, ChangeBatch(folders = listOf(inbox), mails = mails, cursor = "1"), 1)
        }
    }

    @After
    fun tearDown() {
        server.web.close()
        db.close()
    }

    private fun signIn(online: Boolean) {
        // Ohne Netz: Unter dieser Adresse antwortet niemand.
        app.sessions.save(Session(if (online) "${server.web.url("/")}" else "http://127.0.0.1:9/", "demo", emptyList()))
    }

    private fun payload(kind: NoticeKind, account: String?, uid: String?) =
        PushPayload("Nora", "Betreff", "t$kind$account$uid", kind, account, "INBOX".takeIf { account != null }, uid, null, null, null, late = false, badgeOnly = false, testId = null)

    /** Was Android nach dem Antippen startet. [summary]: der Kopf der Gruppe statt der einzelnen Mail. */
    private suspend fun tapped(payload: PushPayload, mail: NoticeMail?, summary: Boolean = false): Intent {
        val manager = app.getSystemService(NotificationManager::class.java)
        manager.cancelAll()
        app.push.notifier.show(payload, mail, quiet = true)
        val shown = manager.activeNotifications.single { (it.tag == payload.tag) != summary }
        return shadowOf(shown.notification.contentIntent).savedIntent
    }

    private fun texts(view: View): List<String> = when (view) {
        is RootForTest -> texts(view.semanticsOwner.unmergedRootSemanticsNode)
        is ViewGroup -> (0 until view.childCount).flatMap { texts(view.getChildAt(it)) }
        else -> emptyList()
    }

    private fun texts(node: SemanticsNode): List<String> =
        node.config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text } + node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty() + node.children.flatMap(::texts)

    /** Startet die App neu und wartet, bis [wanted] gilt. */
    private suspend fun starts(name: String, intent: Intent, wanted: (List<String>) -> Boolean) = ActivityScenario.launch<MainActivity>(intent).use { scenario ->
        var seen = emptyList<String>()
        repeat(500) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            scenario.onActivity {
                // Hier misst sonst niemand die Seite aus, und Listen blieben leer.
                val page = it.window.decorView
                page.measure(View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(2340, View.MeasureSpec.EXACTLY))
                page.layout(0, 0, 1080, 2340)
                seen = texts(page)
            }
            if (app.push.requested.value == null && app.push.requestedAccount.value == null && wanted(seen)) return@use
            delay(20)
        }
        error("$name: $seen")
    }

    @Test
    fun `Jede Benachrichtigung öffnet bei beendeter App, was sie meldet`() = runBlocking<Unit> {
        for (online in listOf(false, true)) {
            signIn(online)
            for (account in listOf("K", "L")) {
                val place = "$account, online: $online"
                val subject = "Betreff ${account}2"
                val notice = NoticeMail(db.mails().byMessageId(account, "${account}2").single().id, "Nora", subject, "", seen = false)
                for (kind in listOf(NoticeKind.MAIL, NoticeKind.RETURNED, NoticeKind.SEND_FAILED, NoticeKind.SNOOZE_FAILED)) {
                    for (known in listOf(notice, null)) starts("$kind $place", tapped(payload(kind, account, "2"), known)) { all -> all.any { subject in it } && all.none { it.endsWith("suchen") } }
                }
                val inbox: (List<String>) -> Boolean = { all -> all.any { subject in it } && "In ${if (account == "K") "Privat" else "Arbeit"} suchen" in all }
                starts("Sammelmeldung $place", tapped(payload(NoticeKind.MORE, account, null), null), inbox)
                starts("Kopf der Gruppe $place", tapped(payload(NoticeKind.MAIL, account, "2"), notice, summary = true), inbox)
                // Inzwischen weg und nie auf dem Handy gewesen.
                if (!online) starts("Unbekannte Mail $place", tapped(payload(NoticeKind.MAIL, account, "99"), null), inbox)
            }
            starts("Test", tapped(payload(NoticeKind.TEST, null, null), null)) { all -> all.any { "Betreff K2" in it } }
            // Termine gibt es vorerst nur im Browser.
            val calendar = tapped(payload(NoticeKind.CALENDAR, "K", null), null)
            assertEquals(Intent.ACTION_VIEW to BrowserPage.CALENDAR.address(app.sessions.session.value!!.server), calendar.action to calendar.dataString)
        }
    }

    /** Die Webansicht hier kann nichts davon. */
    @Implements(WebViewFeature::class)
    class NoWebViewFeatures {
        companion object {
            @JvmStatic
            @Implementation
            fun isFeatureSupported(@Suppress("UNUSED_PARAMETER") name: String) = false
        }
    }
}
