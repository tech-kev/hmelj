package com.hmelj.app.push

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.hmelj.app.HmeljApplication
import com.hmelj.app.sync.LiveReason
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/**
 * Hält den Prozess und damit die Verbindung zum Server am Leben, wenn die App zu ist. Die
 * Verbindung selbst macht LiveConnection, hier steht nur der Grund, warum sie bleiben soll.
 */
class PushService : Service() {
    private val app get() = application as HmeljApplication
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        // Vor allem anderen: Android wartet nur Sekunden auf diesen Aufruf.
        if (!enterForeground()) return stopSelf()
        // Nach einem Neustart durch Android kann inzwischen abgemeldet sein.
        if (app.sessions.session.value == null) return stopSelf()
        app.live.hold(LiveReason.NOTIFICATIONS)
        scope.launch {
            var shown = app.live.connected.value
            app.live.connected.collectLatest { connected ->
                // Von den Sekunden eines Neuaufbaus steht nichts in der Leiste.
                if (!connected) delay(LOST_AFTER_MS)
                if (connected != shown) app.push.notifier.showConnection(connected)
                shown = connected
            }
        }
    }

    // Auch wenn er schon läuft, will Android den Aufruf nach jedem Start noch einmal sehen.
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!enterForeground()) stopSelf()
        return START_STICKY
    }

    override fun onDestroy() {
        app.live.release(LiveReason.NOTIFICATIONS)
        scope.cancel()
        super.onDestroy()
    }

    private fun enterForeground(): Boolean = try {
        ServiceCompat.startForeground(this, Notifier.SERVICE_ID, app.push.notifier.connection(app.live.connected.value), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        true
    } catch (e: IllegalStateException) {
        Log.i("HmeljPush", "Der Dienst darf nicht im Vordergrund laufen: ${e.message}")
        false
    }

    private companion object {
        const val LOST_AFTER_MS = 15_000L
    }
}

/** Nach dem Einschalten des Handys, nach einem Update der App und alle 15 Minuten: Läuft der Dienst, lebt die Verbindung? */
class PushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action !in setOf(ACTION_CHECK, Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED)) return
        val app = context.applicationContext as HmeljApplication
        if (app.sessions.session.value == null) return
        app.push.stayAwake()
        app.push.update()
        app.live.check()
    }

    companion object {
        const val ACTION_CHECK = "com.hmelj.app.push.PRUEFEN"
    }
}

/** Falls Android den Dienst nicht laufen lässt: alle 15 Minuten nachsehen, was es Neues gibt. */
class PushWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as HmeljApplication
        if (app.sessions.session.value == null || !app.push.allowed()) return Result.success()
        app.push.update()
        if (app.live.connected.value) return Result.success()
        return if (app.push.pull()) Result.success() else Result.retry()
    }

    companion object {
        fun schedule(context: Context) {
            val request = PeriodicWorkRequestBuilder<PushWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork("meldungen", ExistingPeriodicWorkPolicy.KEEP, request)
        }
    }
}
