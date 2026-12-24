package com.hmelj.app

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * The safety net under PushConnectionService: every quarter of an hour (Android's
 * shortest interval) it tries to start the service if that is not running, and
 * fetches what has arrived since. So mail is announced a little late, instead of
 * not at all, where a phone maker's battery saver ends the service.
 */
class PushCatchupWorker(context: Context, params: WorkerParameters) : Worker(context, params) {

    override fun doWork(): Result {
        val store = PushStore(applicationContext)
        if (!store.enabled) { cancel(applicationContext); return Result.success() }
        if (PushConnectionService.connected) return Result.success()
        if (PushConnectionService.running) PushConnectionService.poke("worker", onlyIfDown = true)
        else PushControl.start(applicationContext)
        val origin = store.origin ?: return Result.success()
        val token = store.token ?: return Result.success()
        try {
            PushInbox.take(applicationContext, store, PushClient.pull(origin, token, store.cursor))
        } catch (e: PushHttpException) {
            if (e.revoked) PushControl.revoked(applicationContext, token) else store.lastError = e.message
        } catch (e: Exception) {
            store.lastError = e.message ?: e.javaClass.simpleName
        }
        // Not retry(): the next turn is a quarter of an hour away at most.
        return Result.success()
    }

    companion object {
        private const val PERIODIC = "hmelj-push-catchup"
        private const val ONCE = "hmelj-push-catchup-now"
        private val online = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        fun schedule(context: Context) {
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
                PeriodicWorkRequestBuilder<PushCatchupWorker>(15, TimeUnit.MINUTES).setConstraints(online).build(),
            )
        }

        fun now(context: Context) {
            WorkManager.getInstance(context).enqueueUniqueWork(
                ONCE, ExistingWorkPolicy.KEEP, OneTimeWorkRequestBuilder<PushCatchupWorker>().setConstraints(online).build(),
            )
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
        }
    }
}
