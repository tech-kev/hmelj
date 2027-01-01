package com.hmelj.app

import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.webkit.CookieManager
import androidx.core.content.edit
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.WorkManager
import com.hmelj.app.data.session.SessionCookies
import com.hmelj.app.data.session.SessionStore
import com.hmelj.app.data.storage.LocalData
import com.hmelj.app.data.storage.OldApp
import com.hmelj.app.push.PushPrefs
import java.io.File
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Das Update über die frühere App (A06). Die Dateien heißen wie in `Android/app/src/main/java`. */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class)
class OldAppTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val webView = File(context.dataDir, "app_webview/Default/Cookies")
    private val attachment = File(context.cacheDir, "attachments/Vertrag.pdf")

    private fun prefs(name: String) = context.getSharedPreferences(name, Context.MODE_PRIVATE)
    private fun oldFiles() = listOf("codexa_prefs", "hmelj_push", "hmelj_sso").filter { File(context.dataDir, "shared_prefs/$it.xml").exists() }

    /** Was ein Jahr mit der früheren App hinterlässt. */
    @Before
    fun setUp() {
        prefs("codexa_prefs").edit(commit = true) { putString("server_url", "https://post.example").putString("fcm_token", "f").putBoolean("eink_mode", false).putString("bg_color", "#fff") }
        prefs("hmelj_push").edit(commit = true) {
            putBoolean("enabled", true).putString("origin", "https://post.example").putString("deviceId", "d1").putString("token", "geheim").putLong("cursor", 41).putString("installId", "i1")
        }
        prefs("hmelj_sso").edit(commit = true) { putString("state", "x") }
        for (file in listOf(webView, attachment)) file.apply { parentFile!!.mkdirs() }.writeText("alt")
        manager.createNotificationChannel(NotificationChannel("codexa_mail_v2", "New mail", NotificationManager.IMPORTANCE_HIGH))
        manager.notify("m", 7, Notification.Builder(context, "codexa_mail_v2").setSmallIcon(android.R.drawable.ic_menu_send).build())
    }

    private fun workManager() {
        if (!WorkManager.isInitialized()) WorkManager.initialize(context, Configuration.Builder().build())
    }

    /** Ein Start der App bis dorthin, wo sie mit der Arbeit beginnt. */
    private fun start(cookies: (String) -> String? = { "hmelj_session=s%3Aabc.def; andere=1" }): SessionStore {
        LocalData.finishDeletion(context)
        return SessionStore(context).also { OldApp(context, it, PushPrefs(context), cookies).moveIn() }
    }

    @Test
    fun `Server, Sitzung und Push gehen mit, der Rest verschwindet`() {
        workManager()
        val asked = ArrayList<String>()
        val session = start { asked += it; "hmelj_session=s%3Aabc.def; andere=1" }.session.value!!
        assertEquals(listOf("https://post.example/"), asked)
        assertEquals("https://post.example/", session.server)
        assertEquals("geheim" to "i1", session.deviceToken to session.installId)
        assertFalse(session.expired)
        val jar = SessionCookies(session.server.toHttpUrl(), session.cookies)
        assertEquals("s%3Aabc.def", jar.loadForRequest("https://post.example/api/session".toHttpUrl()).first { it.name == "hmelj_session" }.value)
        assertTrue("Nie unverschlüsselt", jar.loadForRequest("http://post.example/api/session".toHttpUrl()).isEmpty())
        assertEquals(41L, PushPrefs(context).cursor)
        assertTrue(oldFiles().isEmpty())
        assertFalse(attachment.exists())
        assertTrue(manager.activeNotifications.isEmpty())
        assertNull(manager.getNotificationChannel("codexa_mail_v2"))
        assertTrue("Solange die Webansicht offen ist, bleiben ihre Dateien", webView.exists())
        // Der nächste Prozess.
        val again = start { error("Die Webansicht ist schon weg") }
        assertFalse(webView.exists())
        assertEquals(session, again.session.value)
        // Ab jetzt gehören die Dateien der neuen App.
        webView.apply { parentFile!!.mkdirs() }.writeText("neu")
        start()
        assertTrue(webView.exists())
    }

    @Test
    fun `Ohne Sitzung bleibt die Adresse, und es kommt die Anmeldung`() {
        workManager()
        for (cookies in listOf<(String) -> String?>({ null }, { "" }, { throw IllegalStateException("keine Webansicht") })) {
            prefs("sitzung").edit(commit = true) { clear() }
            setUp()
            val session = start(cookies).session.value!!
            assertEquals("https://post.example/", session.server)
            assertTrue(session.expired && session.cookies.isEmpty() && session.username.isEmpty())
            assertEquals("i1", session.installId)
            assertNull("Ohne Anmeldung keine Meldungen", session.deviceToken)
            assertTrue(oldFiles().isEmpty())
        }
    }

    @Test
    fun `Bricht der erste Start ab, macht der zweite fertig und ändert nichts mehr`() {
        // Ohne eingerichteten WorkManager endet er mitten im Aufräumen.
        if (!WorkManager.isInitialized()) assertTrue(runCatching { start() }.isFailure) else return
        assertEquals(listOf("codexa_prefs", "hmelj_push", "hmelj_sso"), oldFiles())
        val first = SessionStore(context).session.value!!
        workManager()
        val second = start { "hmelj_session=anders" }.session.value!!
        assertEquals(first, second)
        assertTrue(oldFiles().isEmpty())
        start()
        assertFalse(webView.exists())
    }

    /** Zählt die Zugriffe aufs Handy und bricht beim [end]. ab, so wie ein Prozessende an dieser Stelle. */
    private class Ending(base: Context, private val end: Int) : ContextWrapper(base) {
        var seen = 0
        private fun <T> step(value: () -> T): T = if (++seen == end) throw InterruptedByTest() else value()
        override fun getApplicationContext() = this
        override fun getSharedPreferences(name: String, mode: Int): SharedPreferences = step { super.getSharedPreferences(name, mode) }
        override fun deleteSharedPreferences(name: String) = step { super.deleteSharedPreferences(name) }
        override fun getSystemService(name: String): Any = step { super.getSystemService(name) }
        override fun getCacheDir(): File = step { super.getCacheDir() }
        override fun getFilesDir(): File = step { super.getFilesDir() }
        override fun getDataDir(): File = step { super.getDataDir() }
        override fun getNoBackupFilesDir(): File = step { super.getNoBackupFilesDir() }
        override fun databaseList(): Array<String> = step { super.databaseList() }
    }

    private class InterruptedByTest : Error()

    @Test
    fun `Gleich an welcher Stelle er abbricht, der nächste Start wird fertig`() {
        workManager()
        fun run(context: Context) {
            OldApp(context, SessionStore(this.context), PushPrefs(this.context), { "hmelj_session=s%3Aabc.def" }).moveIn()
        }
        var stops = 0
        for (end in 1..200) {
            prefs("sitzung").edit(commit = true) { clear() }
            PushPrefs(context).cursor = null
            File(context.noBackupFilesDir, "webansicht-alt").delete()
            setUp()
            val ending = Ending(context, end)
            val stopped = runCatching { run(ending) }.exceptionOrNull()
            if (stopped == null) break
            assertTrue("$stopped", stopped is InterruptedByTest)
            stops++
            run(context)
            val session = SessionStore(context).session.value!!
            assertEquals("Abbruch $end", listOf("https://post.example/", "geheim", "i1"), listOf(session.server, session.deviceToken, session.installId))
            assertFalse("Abbruch $end", session.expired)
            assertEquals("Abbruch $end", 41L, PushPrefs(context).cursor)
            assertTrue("Abbruch $end", oldFiles().isEmpty() && !attachment.exists() && manager.activeNotifications.isEmpty())
            assertNull("Abbruch $end", manager.getNotificationChannel("codexa_mail_v2"))
            run(context)
            assertFalse("Abbruch $end", webView.exists())
        }
        assertTrue("Nur $stops Stellen", stops >= 15)
    }

    @Test
    fun `Der Push-Zugang eines anderen Servers bleibt zurück`() {
        workManager()
        prefs("hmelj_push").edit(commit = true) { putString("origin", "https://frueher.example") }
        val session = start().session.value!!
        assertEquals("https://post.example/", session.server)
        assertNull(session.deviceToken)
        assertNull(PushPrefs(context).cursor)
    }

    @Test
    fun `Nie benutzt oder unbrauchbar, dann beginnt die App von vorn`() {
        workManager()
        prefs("codexa_prefs").edit(commit = true) { putString("server_url", "kein server") }
        prefs("hmelj_push").edit(commit = true) { clear() }
        assertNull(start().session.value)
        assertTrue(oldFiles().isEmpty())
    }

    @Test
    fun `Das Cookie kommt aus der Webansicht`() {
        workManager()
        CookieManager.getInstance().setCookie("https://post.example", "hmelj_session=echt")
        LocalData.finishDeletion(context)
        val sessions = SessionStore(context)
        OldApp(context, sessions, PushPrefs(context)).moveIn()
        assertEquals(listOf("hmelj_session=echt; Path=/; HttpOnly; Secure"), sessions.session.value!!.cookies)
    }
}
