package com.hmelj.app.data.session

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import java.io.File
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Meldet das Gerät am Server ab, wenn der beim Abmelden nicht zu erreichen war. Nur dafür bleibt
 * der Schlüssel des Geräts liegen, sonst nichts: Er öffnet keine Mails, und danach ist er weg.
 */
object Goodbye {
    /** Vor dem Abmelden, damit es auch gilt, wenn die App dabei beendet wird. */
    fun prepare(context: Context, session: Session) {
        session.deviceToken?.let { file(context).writeText("${session.server}\n$it") }
    }

    fun done(context: Context) {
        file(context).delete()
    }

    /** Beim Start der App: Steht noch ein Abschied aus, geht er hinaus, sobald Netz da ist. */
    fun resume(context: Context) {
        if (!file(context).exists()) return
        val request = OneTimeWorkRequestBuilder<GoodbyeWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("abschied", ExistingWorkPolicy.KEEP, request)
    }

    /** Wahr, wenn nichts mehr zu tun ist. */
    suspend fun send(context: Context, connect: (HttpUrl) -> ServerClient = { ServerClient(it) }): Boolean {
        val lines = runCatching { file(context).readLines() }.getOrDefault(emptyList())
        val server = lines.firstOrNull()?.toHttpUrlOrNull()
        // Kennt der Server den Schlüssel nicht mehr, ist das Gerät schon abgemeldet.
        if (server != null && lines.size > 1 && !isOver(connect(server).forgetDevice(lines[1]))) return false
        done(context)
        return true
    }

    fun isOver(answer: ServerResult<*>) = answer != ServerResult.Offline && (answer as? ServerResult.Rejected)?.let { it.status >= 500 } != true

    private fun file(context: Context) = File(context.noBackupFilesDir, "abschied")
}

class GoodbyeWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = if (Goodbye.send(applicationContext)) Result.success() else Result.retry()
}
