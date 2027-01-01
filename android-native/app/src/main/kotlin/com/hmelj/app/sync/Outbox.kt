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
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.push.Awake
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Leert den Ausgang, solange der Prozess lebt: sofort nach jeder Aktion, wenn der Server
 * wieder da ist und wenn eine Wartezeit endet. Was liegen bleibt, holt [OutboxWorker] nach,
 * auch wenn Android die App längst beendet hat.
 */
class Outbox(
    private val db: HmeljDatabase,
    private val sender: OutboxSender,
    private val scope: CoroutineScope,
    private val awake: Awake,
    private val sync: suspend (accountId: String) -> Unit,
    private val scheduleWork: () -> Unit,
) {
    private val signals = Channel<Unit>(Channel.CONFLATED)

    /** Es gibt etwas zu tun, oder es geht vielleicht wieder. */
    fun kick() {
        signals.trySend(Unit)
    }

    /** Der Nutzer hat gerade etwas getan. */
    fun queued() {
        scheduleWork()
        kick()
    }

    /** Je Konto eine eigene Schleife: Hängt ein Mailserver, geht bei den anderen alles sofort hinaus. */
    suspend fun run(): Unit = coroutineScope {
        val lines = HashMap<String, Channel<Unit>>()
        while (true) {
            for (account in withDatabaseErrors({ emptyList() }) { db.outbox().accountsWaiting() }) {
                val line = lines.getOrPut(account) { Channel<Unit>(Channel.CONFLATED).also { launch { run(account, it) } } }
                line.trySend(Unit)
            }
            signals.receive()
        }
    }

    private suspend fun run(accountId: String, signals: Channel<Unit>) {
        var failures = 0
        var pause: Long? = null
        while (true) {
            if (pause == null) signals.receive() else withTimeoutOrNull(pause) { signals.receive() }
            val result = withDatabaseErrors({ DrainResult(Drained.OFFLINE, emptySet()) }) { awake.during { sender.drain(accountId) } }
            for (account in result.touched) scope.launch { sync(account) }
            failures = if (result.state == Drained.OFFLINE) failures + 1 else 0
            pause = when (result.state) {
                // Ohne Sitzung hilft Warten nicht, nach der Anmeldung kommt ein Zeichen.
                Drained.EMPTY, Drained.SIGNED_OUT -> null
                Drained.LATER -> sender.nextIn(accountId)?.coerceIn(200, LONGEST_PAUSE_MS) ?: FIRST_PAUSE_MS
                Drained.OFFLINE -> (FIRST_PAUSE_MS shl failures.coerceAtMost(5)).coerceAtMost(LONGEST_PAUSE_MS)
            }
        }
    }

    private companion object {
        const val FIRST_PAUSE_MS = 3_000L
        const val LONGEST_PAUSE_MS = 60_000L
    }
}

/** Bringt den Ausgang zum Server, sobald es ein Netz gibt. */
class OutboxWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as HmeljApplication
        if (app.sessions.session.value?.expired != false) return Result.success()
        val result = withDatabaseErrors({ DrainResult(Drained.OFFLINE, emptySet()) }) { app.sender.drain() }
        result.touched.forEach { app.sync.syncAccount(it) }
        return if (result.state == Drained.LATER || result.state == Drained.OFFLINE) Result.retry() else Result.success()
    }

    companion object {
        private const val NAME = "ausgang"

        fun schedule(context: Context) {
            val request = OneTimeWorkRequestBuilder<OutboxWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setBackoffCriteria(BackoffPolicy.LINEAR, 30, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(NAME, ExistingWorkPolicy.KEEP, request)
        }
    }
}
