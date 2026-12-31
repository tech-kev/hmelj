package com.hmelj.app.sync

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobParameters
import android.app.job.JobService
import android.content.Intent
import com.hmelj.app.HmeljApplication
import com.hmelj.app.MainActivity
import com.hmelj.app.R
import com.hmelj.app.data.session.DownloadChoice
import com.hmelj.app.data.storage.OfflineStatus
import java.text.NumberFormat
import java.util.Locale
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Das Laden des ganzen Bestands, siehe [Downloads]. Den Fortschritt kennt nur die Datenbank. */
class DownloadJobService : JobService() {
    private val app get() = application as HmeljApplication
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var work: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        val notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Mails aufs Handy laden", NotificationManager.IMPORTANCE_LOW))
        setNotification(params, NOTIFICATION, notification(null), JOB_END_NOTIFICATION_POLICY_REMOVE)
        work = scope.launch {
            val progress = launch { app.offline.observe().collect { setNotification(params, NOTIFICATION, notification(it), JOB_END_NOTIFICATION_POLICY_REMOVE) } }
            val again = load()
            progress.cancel()
            jobFinished(params, again)
        }
        return true
    }

    /** Wahr: Android soll es später noch einmal versuchen. */
    private suspend fun load(): Boolean {
        var failures = 0
        while (true) {
            val synced = app.sync.syncAll()
            if (synced == SyncOutcome.SIGNED_OUT) return false
            if (synced == SyncOutcome.FULL) {
                app.prefs.setDownload(DownloadChoice.FULL)
                return false
            }
            val loaded = app.content.loadAll()
            when (loaded) {
                LoadOutcome.FULL -> {
                    app.prefs.setDownload(DownloadChoice.FULL)
                    return false
                }
                LoadOutcome.SIGNED_OUT -> return false
                LoadOutcome.DONE, LoadOutcome.FAILED -> when (synced) {
                    SyncOutcome.DONE -> return false
                    // Der Server stellt seinen Bestand gerade erst zusammen. Das darf dauern.
                    SyncOutcome.NOT_READY -> failures = 0
                    else -> if (++failures > MAX_FAILURES) return true
                }
                LoadOutcome.STALE, LoadOutcome.OFFLINE -> if (++failures > MAX_FAILURES) return true
            }
            delay(RETRY_MS)
        }
    }

    override fun onStopJob(params: JobParameters): Boolean {
        work?.cancel()
        // Im Verwalter laufender Apps beendet: Das ist dasselbe wie „Anhalten“.
        if (params.stopReason == JobParameters.STOP_REASON_USER) {
            app.prefs.setDownload(DownloadChoice.PAUSED)
            return false
        }
        return app.prefs.download.value == DownloadChoice.ON
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun notification(status: OfflineStatus?): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_download)
            .setContentTitle("Mails kommen aufs Handy")
            .setContentText(status?.let { "${NUMBER.format(it.stored)} von ${NUMBER.format(it.total)}" })
            .setProgress(status?.total ?: 0, status?.stored ?: 0, status == null)
            .setContentIntent(open)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .build()
    }

    private companion object {
        const val CHANNEL = "laden"
        const val NOTIFICATION = 1
        const val MAX_FAILURES = 5
        const val RETRY_MS = 15_000L
        val NUMBER: NumberFormat = NumberFormat.getIntegerInstance(Locale.GERMANY)
    }
}
