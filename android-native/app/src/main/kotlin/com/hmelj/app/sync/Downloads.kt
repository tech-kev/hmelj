package com.hmelj.app.sync

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.data.session.DownloadChoice

/**
 * Startet und hält das Laden des ganzen Bestands an. Es läuft als vom Nutzer gestartete
 * Datenübertragung ([DownloadJobService]): Android beendet sie nicht nach ein paar Minuten
 * wie andere Hintergrundarbeit und wartet von selbst auf WLAN.
 */
class Downloads(private val context: Context, private val prefs: DevicePrefs) {
    private val scheduler = context.getSystemService(JobScheduler::class.java)

    fun start() {
        prefs.setDownload(DownloadChoice.ON)
        schedule()
    }

    /** Ein Auftrag steht an oder läuft. */
    val scheduled: Boolean get() = scheduler.getPendingJob(JOB) != null

    fun later() = prefs.setDownload(DownloadChoice.LATER)

    fun pause() {
        prefs.setDownload(DownloadChoice.PAUSED)
        scheduler.cancel(JOB)
    }

    /** Beim Öffnen der App: Android kann den Auftrag inzwischen verworfen haben, etwa nach einem Neustart. */
    fun resume() {
        if (prefs.download.value == DownloadChoice.ON) schedule()
    }

    private fun schedule() {
        if (scheduler.getPendingJob(JOB) != null) return
        val wifi = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            // Der eigene Server kann auch in einem Netz ohne Internet stehen.
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            .build()
        scheduler.schedule(
            JobInfo.Builder(JOB, ComponentName(context, DownloadJobService::class.java))
                .setUserInitiated(true)
                // Auch nach einem Neustart des Handys weiter, ohne dass jemand die App öffnet.
                .setPersisted(true)
                .setRequiredNetwork(wifi)
                .setEstimatedNetworkBytes(ESTIMATED_BYTES, JobInfo.NETWORK_BYTES_UNKNOWN.toLong())
                .build(),
        )
    }

    companion object {
        const val JOB = 1
        private const val ESTIMATED_BYTES = 1_000_000_000L
    }
}
