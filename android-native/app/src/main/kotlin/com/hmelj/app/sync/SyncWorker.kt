package com.hmelj.app.sync

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.session.DownloadChoice
import java.util.concurrent.TimeUnit
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.minutes
import kotlinx.coroutines.withTimeoutOrNull

/** Gleicht ab und zu im Hintergrund ab, auch wenn die App lange nicht offen war, und räumt auf. */
class SyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as HmeljApplication
        if (app.sessions.session.value?.expired != false) return Result.success()
        withDatabaseErrors({ }) { app.sender.drain() }
        withDatabaseErrors({ }) { app.mailSender.drain() }
        val outcome = app.sync.syncAll()
        if (outcome != SyncOutcome.OFFLINE && outcome != SyncOutcome.SIGNED_OUT) app.content.loadRecent()
        withDatabaseErrors({ }) {
            ChangeApplier(app.database).deleteOrphans(System.currentTimeMillis() - KEPT_DAYS.days.inWholeMilliseconds)
            app.removeBeyondScope()
            app.files.deleteUnused(app.database)
            app.draftFiles.deleteUnused(app.database)
            app.documents.refresh()
        }
        // Hat Android den Auftrag für den ganzen Bestand verworfen, geht es hier ein Stück weiter.
        if (outcome == SyncOutcome.DONE && app.prefs.download.value == DownloadChoice.ON && !app.downloads.scheduled && app.isUnmetered()) {
            withTimeoutOrNull(PIECE_MINUTES.minutes) { app.content.loadAll() }
        }
        app.sharedFiles.deleteOld()
        // Der nächste Lauf kommt ohnehin, ein eigener Versuch dazwischen lohnt nur ohne Verbindung.
        return if (outcome == SyncOutcome.OFFLINE && runAttemptCount < 3) Result.retry() else Result.success()
    }

    companion object {
        private const val NAME = "abgleich"

        /** So lange behält die App den Text einer Mail, die in keinem Ordner mehr liegt. */
        private const val KEPT_DAYS = 7

        /** Nach zehn Minuten beendet Android einen Hintergrundlauf. */
        private const val PIECE_MINUTES = 7

        fun schedule(context: Context) {
            val request = PeriodicWorkRequestBuilder<SyncWorker>(30, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, request)
        }
    }
}
