package com.hmelj.app.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.db.withDatabaseErrors
import java.util.concurrent.TimeUnit

/** Sendet und sichert Geschriebenes, auch wenn Android die App längst beendet hat. */
class MailWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as HmeljApplication
        if (app.sessions.session.value?.expired != false) return Result.success()
        val result = withDatabaseErrors({ DrainResult(Drained.OFFLINE, emptySet()) }) { app.mailSender.drain() }
        result.touched.forEach { app.afterMail(it) }
        return if (result.state == Drained.OFFLINE || app.mailSender.urgent()) Result.retry() else Result.success()
    }

    companion object {
        private const val NAME = "senden"

        fun schedule(context: Context) {
            val request = OneTimeWorkRequestBuilder<MailWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(NAME, ExistingWorkPolicy.KEEP, request)
        }
    }
}
