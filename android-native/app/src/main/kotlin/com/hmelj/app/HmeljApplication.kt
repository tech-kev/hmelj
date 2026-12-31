package com.hmelj.app

import android.app.Application
import android.app.job.JobScheduler
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.work.WorkManager
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.data.session.DownloadChoice
import com.hmelj.app.data.session.ServerLink
import com.hmelj.app.data.session.Session
import com.hmelj.app.data.session.SessionStore
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.data.storage.LocalData
import com.hmelj.app.data.storage.OfflineStatusReader
import com.hmelj.app.data.storage.SharedFiles
import com.hmelj.app.data.storage.offlineSince
import com.hmelj.app.login.SignIn
import com.hmelj.app.login.SignInError
import com.hmelj.app.login.SignInResult
import com.hmelj.app.login.SsoLogin
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.Downloads
import com.hmelj.app.sync.LiveConnection
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.SyncWorker
import com.hmelj.app.ui.mail.RemoteImages
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject

/** Alles, was die ganze App teilt. Entsteht erst beim ersten Zugriff. */
class HmeljApplication : Application() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val database by lazy { HmeljDatabase.open(this) }
    val mails by lazy { MailRepository(database) }
    val sessions by lazy { SessionStore(this) }
    val prefs by lazy { DevicePrefs(this) }
    val files by lazy { FileStore(this) }
    val sharedFiles by lazy { SharedFiles(this) }
    val remoteImages by lazy { RemoteImages(cacheDir) }
    val link by lazy { ServerLink(sessions) }
    val sync by lazy { MailSync(database, link::client) }
    val content by lazy {
        ContentLoader(database, mails, files, link::client, unmetered = ::isUnmetered, wantsAll = { prefs.download.value == DownloadChoice.ON })
    }
    val offline by lazy { OfflineStatusReader(database, files) }
    val downloads by lazy { Downloads(this, prefs) }
    val live by lazy {
        LiveConnection(database, sessions, link, sync, content, connectivity, Build.MODEL, "hmelj-android/${BuildConfig.VERSION_NAME}")
    }
    val signIn = SignIn()
    val sso by lazy { SsoLogin(this) }

    /** Eine Anmeldung über den Browser, die gerade abgeschlossen wird oder gescheitert ist. */
    sealed interface SsoState {
        data object Idle : SsoState
        data object Working : SsoState
        data class Failed(val reason: SignInError) : SsoState
    }

    private val ssoResult = MutableStateFlow<SsoState>(SsoState.Idle)
    val ssoState: StateFlow<SsoState> = ssoResult

    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }

    override fun onCreate() {
        super.onCreate()
        // Ein Abmelden, das nicht fertig wurde, geht jeder anderen Arbeit vor.
        LocalData.finishDeletion(this)
        val process = ProcessLifecycleOwner.get()
        process.lifecycleScope.launch(Dispatchers.Default) {
            process.repeatOnLifecycle(Lifecycle.State.STARTED) {
                if (prefs.download.value == DownloadChoice.ON && offline.read().missing > 0) downloads.resume()
                live.run()
            }
        }
    }

    /** Ändert, was von einem Konto offline liegen soll. Zu viel Geladenes geht gleich, Fehlendes kommt nach. */
    suspend fun setOfflineScope(accountId: String, scope: String) {
        database.accounts().setOfflineScope(accountId, scope)
        val account = database.accounts().byId(accountId) ?: return
        mails.removeBodies(accountId, database.offlineSince(account, System.currentTimeMillis()))
        downloads.resume()
    }

    /** Die neue Sitzung gilt ab jetzt. Bei demselben Benutzer bleibt alles Gespeicherte, die Kontenliste prüft der Abgleich. */
    suspend fun signedIn(new: Session) {
        val old = sessions.session.value
        if (old != null && old.username != new.username) database.accounts().everyone().forEach { database.accounts().delete(it.id) }
        link.reset()
        sessions.save(if (old == null) new else new.copy(installId = old.installId))
        ssoResult.value = SsoState.Idle
        SyncWorker.schedule(this)
    }

    /** Die Rückkehr aus dem Browser. */
    fun finishSso(redirect: Uri) {
        val answer = sso.answer(redirect)
        if (answer !is SsoLogin.Answer.Code) {
            ssoResult.value = if (answer is SsoLogin.Answer.Failed) SsoState.Failed(answer.reason) else SsoState.Idle
            return
        }
        ssoResult.value = SsoState.Working
        scope.launch {
            when (val result = signIn.withSso(answer.base, answer.code, answer.verifier)) {
                is SignInResult.Done -> signedIn(result.session)
                is SignInResult.Failed -> ssoResult.value = SsoState.Failed(result.reason)
                is SignInResult.CodeNeeded -> ssoResult.value = SsoState.Failed(SignInError.SSO_FAILED)
            }
        }
    }

    fun clearSsoError() {
        ssoResult.value = SsoState.Idle
    }

    /**
     * Abmelden: löscht alles vom Handy, auch ohne Netz, und beginnt mit einem neuen Prozess
     * bei der Anmeldung. Ab der ersten Zeile gilt es, auch wenn die App dabei beendet wird.
     */
    suspend fun signOut() = withContext(Dispatchers.IO) {
        LocalData.requestDeletion(this@HmeljApplication)
        getSystemService(JobScheduler::class.java).cancelAll()
        WorkManager.getInstance(this@HmeljApplication).cancelAllWork()
        // Der Server soll die Sitzung und das Gerät vergessen. Antwortet er nicht, laufen beide von selbst ab.
        withTimeoutOrNull(GOODBYE_MS) {
            link.client()?.let { client ->
                sessions.session.value?.deviceToken?.let { client.forgetDevice(it) }
                client.post("api/logout", JsonObject(emptyMap()), JsonObject.serializer(), JsonObject.serializer())
            }
        }
        LocalData.delete(this@HmeljApplication)
        startActivity(Intent.makeRestartActivityTask(packageManager.getLaunchIntentForPackage(packageName)!!.component))
        Runtime.getRuntime().exit(0)
    }

    private fun isUnmetered(): Boolean =
        connectivity.getNetworkCapabilities(connectivity.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) == true

    private companion object {
        const val GOODBYE_MS = 3_000L
    }
}
