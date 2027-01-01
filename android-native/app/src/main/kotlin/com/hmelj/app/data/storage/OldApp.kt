package com.hmelj.app.data.storage

import android.app.NotificationManager
import android.content.Context
import android.content.SharedPreferences
import android.webkit.CookieManager
import androidx.core.content.edit
import androidx.work.WorkManager
import com.hmelj.app.data.session.Session
import com.hmelj.app.data.session.SessionStore
import com.hmelj.app.push.PushPrefs
import java.io.File
import java.util.UUID
import kotlin.concurrent.thread
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Der Umstieg von der früheren App, die nur die Weboberfläche zeigte (Ordner `Android/`). Sie hatte
 * dieselbe Kennung, deshalb liegen ihre Dateien nach dem Update noch da. Übernommen werden Server,
 * Sitzung und der Zugang für Benachrichtigungen, der Rest wird gelöscht.
 *
 * Läuft beim Start vor allem anderen und jedes Mal ganz, bis die Datei mit der Serveradresse weg
 * ist: Die geht als Letzte. Endet die App vorher, übernimmt der nächste Start dasselbe noch einmal,
 * nur nicht über eine Sitzung, die es schon gibt.
 */
class OldApp(
    private val context: Context, private val sessions: SessionStore, private val push: PushPrefs,
    /** Was die Webansicht für diese Adresse an Cookies hat. Wirft, wenn es auf dem Handy gerade keine Webansicht gibt. */
    private val cookiesOf: (String) -> String? = { CookieManager.getInstance().getCookie(it) },
) {
    fun moveIn() {
        // Nur vor der ersten Webansicht dieses Prozesses, danach sind ihre Dateien offen.
        dropBrowser()
        if (!fileOf(MAIN).exists() && !fileOf(PUSH).exists()) return
        if (sessions.session.value == null) takeOver()
        cleanUp()
    }

    private fun takeOver() {
        val old = context.getSharedPreferences(PUSH, Context.MODE_PRIVATE)
        val server = addressOf(text(context.getSharedPreferences(MAIN, Context.MODE_PRIVATE), "server_url")) ?: addressOf(text(old, "origin")) ?: return
        val cookies = try {
            cookiesOf(server.toString())
        } catch (_: RuntimeException) {
            // Android aktualisiert die Webansicht gerade, oder sie fehlt. Dann meldet sich der Nutzer neu an.
            null
        }.orEmpty().split(';').map { it.trim() }.filter { '=' in it }
        // Der Zugang gilt nur beim selben Server. Die Kennung bleibt, damit der Server kein zweites Gerät daraus macht.
        val same = addressOf(text(old, "origin")) == server && old.getBoolean("enabled", false)
        val token = text(old, "token").takeIf { same && cookies.isNotEmpty() }
        if (token != null && push.cursor == null) push.cursor = runCatching { old.getLong("cursor", 0) }.getOrDefault(0).takeIf { it > 0 }
        // Wer angemeldet ist, sagt gleich der Server. Ohne Cookie ist nur die Adresse schon da, und es kommt die Anmeldung.
        sessions.save(
            Session(
                server.toString(), username = "", cookies.map { "$it; Path=/; HttpOnly" + if (server.isHttps) "; Secure" else "" },
                text(old, "installId") ?: UUID.randomUUID().toString(), token, expired = cookies.isEmpty(),
            ),
        )
    }

    private fun cleanUp() {
        val notifications = context.getSystemService(NotificationManager::class.java)
        CHANNELS.forEach { channel ->
            notifications.activeNotifications.filter { it.notification.channelId == channel }.forEach { notifications.cancel(it.tag, it.id) }
            notifications.deleteNotificationChannel(channel)
        }
        WorkManager.getInstance(context).run { WORK.forEach(::cancelUniqueWork) }
        File(context.cacheDir, "attachments").deleteRecursively()
        context.filesDir.listFiles { file -> file.name.startsWith("PersistedInstallation") }.orEmpty().forEach { it.delete() }
        context.databaseList().filter { it.startsWith("com.google.android.datatransport") }.forEach(context::deleteDatabase)
        prefsDir.listFiles { file -> file.name.startsWith("com.google.") }.orEmpty().forEach { context.deleteSharedPreferences(it.name.removeSuffix(".xml")) }
        // Die Webansicht hat ihre Dateien eben gelesen und hält sie offen. Sie gehen beim nächsten Start.
        browserMarker.writeText("")
        for (name in listOf(SSO, PUSH, MAIN)) {
            context.getSharedPreferences(name, Context.MODE_PRIVATE).edit(commit = true) { clear() }
            context.deleteSharedPreferences(name)
        }
    }

    private fun dropBrowser() {
        if (!browserMarker.exists()) return
        val old = BROWSER.map { File(context.dataDir, it) } + BROWSER_CACHE.map { File(context.cacheDir, it) }
        val discarded = old.filter { it.exists() }.mapNotNull { dir ->
            File(context.noBackupFilesDir, "${LocalData.DISCARDED}${dir.name}-${System.nanoTime()}").takeIf(dir::renameTo) ?: null.also { dir.deleteRecursively() }
        }
        browserMarker.delete()
        // Bricht es ab, räumt LocalData beim nächsten Start den Rest weg.
        if (discarded.isNotEmpty()) thread(name = "altes löschen") { discarded.forEach { it.deleteRecursively() } }
    }

    private val browserMarker get() = File(context.noBackupFilesDir, "webansicht-alt")
    private val prefsDir get() = File(context.dataDir, "shared_prefs")
    private fun fileOf(name: String) = File(prefsDir, "$name.xml")

    private fun text(prefs: SharedPreferences, name: String): String? = (prefs.all[name] as? String)?.trim()?.ifEmpty { null }

    private fun addressOf(text: String?): HttpUrl? = text?.let { "${it.trimEnd('/')}/".toHttpUrlOrNull() }?.newBuilder()?.query(null)?.fragment(null)?.build()

    private companion object {
        const val MAIN = "codexa_prefs"
        const val PUSH = "hmelj_push"
        const val SSO = "hmelj_sso"
        val CHANNELS = listOf("codexa_mail", "codexa_mail_v2", "codexa_unread_badge", "hmelj_calendar", "hmelj_followup", "hmelj_connection")
        val WORK = listOf("hmelj-push-catchup", "hmelj-push-catchup-now", "codexa-push-token", "codexa-badge-refresh")
        val BROWSER = listOf("app_webview", "app_textures", "app_hws_webview")
        val BROWSER_CACHE = listOf("WebView", "org.chromium.android_webview")
    }
}
