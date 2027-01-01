package com.hmelj.app.push

import android.app.ActivityManager
import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.net.ServerResult
import kotlin.time.Duration.Companion.minutes
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Neue Mails melden, auch wenn die App zu ist: hält den Dienst am Laufen und kennt den Weg von einer Meldung zur Mail. */
class Push(private val app: HmeljApplication) {
    val prefs = PushPrefs(app)
    val notifier by lazy { Notifier(app, app.database, prefs, hidesContent = { app.lock.enabled.value || !prefs.showContent.value }) { app.sessions.session.value?.server } }
    val events by lazy { PushEvents(prefs, notifier, ::fetch, ::acknowledge, awake, SystemClock::elapsedRealtime) }

    private val manager get() = app.getSystemService(NotificationManager::class.java)
    val awake by lazy { Awake(app.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hmelj:push")) }

    /** Android zeigt Benachrichtigungen dieser App. */
    fun allowed(): Boolean = manager.areNotificationsEnabled()

    /** Android lässt die Verbindung auch dann in Ruhe, wenn das Handy lange liegt. */
    fun unrestricted(): Boolean =
        app.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(app.packageName) &&
            !app.getSystemService(ActivityManager::class.java).isBackgroundRestricted

    /** Startet oder beendet den Dienst, je nachdem, ob es etwas zu melden gäbe. Schadet nie. */
    fun update() {
        val service = Intent(app, PushService::class.java)
        if (app.sessions.session.value == null || !allowed()) {
            app.stopService(service)
            alarms.cancel(check())
            return
        }
        notifier.recount()
        PushWorker.schedule(app)
        scheduleCheck()
        try {
            app.startForegroundService(service)
        } catch (_: IllegalStateException) {
            // Aus dem Hintergrund erlaubt Android das nicht immer. Bis zum nächsten Öffnen holt PushWorker ab.
            Log.i(TAG, "Der Dienst darf gerade nicht starten")
        }
    }

    /** Vor dem Abmelden. */
    fun stop() {
        app.stopService(Intent(app, PushService::class.java))
        alarms.cancel(check())
        Notifier.forgetEverything(app)
    }

    private val alarms get() = app.getSystemService(AlarmManager::class.java)

    private fun check() = PendingIntent.getBroadcast(
        app, 0, Intent(app, PushReceiver::class.java).setAction(PushReceiver.ACTION_CHECK), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    /** Der nächste Blick auf die Verbindung. Ungenau, kommt aber auch durch, wenn das Handy schläft. */
    private fun scheduleCheck() =
        alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_EVERY.inWholeMilliseconds, check())

    /** Lebt die Verbindung nicht mehr, bleibt Zeit für eine neue und was sie nachreicht. */
    fun checkConnection() {
        if (app.live.check()) return
        app.scope.launch { awake.during { delay(RECONNECT_MS) } }
    }

    /** Ohne stehende Verbindung: abholen, was es inzwischen gibt. Falsch, wenn der Server nicht antwortet. */
    suspend fun pull(): Boolean {
        val token = app.sessions.session.value?.deviceToken ?: return true
        val client = app.link.deviceClient() ?: return true
        return when (val answer = client.getAsDevice("api/device/pull?since=${prefs.cursor ?: ""}", token, JsonObject.serializer())) {
            is ServerResult.Success -> true.also { events.take(answer.value) }
            else -> false
        }
    }

    /** Die Mail zu einer Meldung, mit Text. Dauert das zu lange, läuft es weiter und die Meldung kommt schon einmal. */
    private suspend fun fetch(payload: PushPayload): NoticeMail? {
        val account = payload.accountId ?: return null
        val found = app.scope.async {
            val id = find(account, payload.folder, payload.uid, payload.messageId) ?: run {
                app.sync.syncAccount(account)
                find(account, payload.folder, payload.uid, payload.messageId)
            } ?: return@async null
            app.content.loadNow(id)
            app.database.mails().byId(id)
        }
        val mail = withTimeoutOrNull(FETCH_MS) { found.await() } ?: find(account, payload.folder, payload.uid, payload.messageId)?.let { app.database.mails().byId(it) }
        return mail?.let(::noticeOf)
    }

    private fun noticeOf(mail: MailEntity) = NoticeMail(mail.id, mail.fromName.ifBlank { mail.fromAddress }, mail.subject, mail.preview, mail.seen)

    private suspend fun find(accountId: String, folder: String?, uid: String?, messageId: String?): Long? =
        (if (folder != null && uid != null) app.database.mails().idAt(accountId, folder, uid) else null)
            ?: messageId?.trim('<', '>', ' ')?.let { app.database.mails().byMessageId(accountId, it).firstOrNull { known -> known.orphanedAt == null }?.id }

    private fun acknowledge(testId: String?) {
        app.scope.launch {
            val token = app.sessions.session.value?.deviceToken ?: return@launch
            app.link.deviceClient()?.postAsDevice("api/device/ack", token, JsonObject(testId?.let { mapOf("testId" to JsonPrimitive(it)) }.orEmpty()))
        }
    }

    private val opening = MutableStateFlow<OpenRequest?>(null)

    /** Was nach dem Antippen einer Benachrichtigung zu öffnen ist. */
    val requested: StateFlow<OpenRequest?> = opening

    private val account = MutableStateFlow<String?>(null)

    /** Das Konto, das die Liste dabei zeigen soll. So führt Zurück aus der Mail dorthin. */
    val requestedAccount: StateFlow<String?> = account

    fun open(request: OpenRequest) {
        if (request.accountId != null) account.value = request.accountId
        opening.value = request
    }

    fun accountShown(id: String) {
        account.compareAndSet(id, null)
    }

    /** Erledigt, falls inzwischen nichts anderes angetippt wurde. */
    fun opened(request: OpenRequest) {
        opening.compareAndSet(request, null)
    }

    /** Die Mail zu [request]. War sie beim Melden noch nicht auf dem Handy, wartet das einen Abgleich lang. */
    suspend fun resolve(request: OpenRequest): Long? {
        request.mailId?.let { id -> if (app.database.mails().byId(id) != null) return id }
        if (request.uid == null || request.accountId == null) return null
        return find(request.accountId, request.folder, request.uid, null) ?: run {
            withTimeoutOrNull(FETCH_MS) { app.scope.launch { app.sync.syncAccount(request.accountId) }.join() }
            find(request.accountId, request.folder, request.uid, null)
        }
    }

    companion object {
        private const val TAG = "HmeljPush"
        private val CHECK_EVERY = 15.minutes
        private const val RECONNECT_MS = 20_000L
        private const val FETCH_MS = 10_000L
    }
}
