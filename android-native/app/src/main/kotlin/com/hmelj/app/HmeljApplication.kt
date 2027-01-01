package com.hmelj.app

import android.app.Application
import android.app.job.JobScheduler
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.view.accessibility.AccessibilityManager
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.sqlite.SQLiteException
import androidx.work.WorkManager
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OfflineScope
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.mail.MailAnswers
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.SessionInfo
import com.hmelj.app.data.search.SavedSearches
import com.hmelj.app.data.search.ServerSearch
import com.hmelj.app.data.session.AppLock
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.data.session.DownloadChoice
import com.hmelj.app.data.session.Goodbye
import com.hmelj.app.data.session.ServerLink
import com.hmelj.app.data.session.Session
import com.hmelj.app.data.session.SessionStore
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.data.storage.LocalData
import com.hmelj.app.data.storage.OfflineStatusReader
import com.hmelj.app.data.storage.OldApp
import com.hmelj.app.data.storage.SharedFiles
import com.hmelj.app.data.storage.offlineSince
import com.hmelj.app.login.SignIn
import com.hmelj.app.login.SignInError
import com.hmelj.app.login.SignInResult
import com.hmelj.app.login.SsoLogin
import com.hmelj.app.push.Notifier
import com.hmelj.app.push.Push
import com.hmelj.app.sync.AccountGate
import com.hmelj.app.sync.ChangeApplier
import com.hmelj.app.sync.ComposeDocuments
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.Downloads
import com.hmelj.app.sync.LiveConnection
import com.hmelj.app.sync.LiveReason
import com.hmelj.app.sync.LoginPauses
import com.hmelj.app.sync.MailSender
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.MailWorker
import com.hmelj.app.sync.Outbox
import com.hmelj.app.sync.OutboxSender
import com.hmelj.app.sync.OutboxWorker
import com.hmelj.app.sync.SyncWorker
import com.hmelj.app.ui.compose.Outgoing
import com.hmelj.app.ui.mail.RemoteImages
import com.hmelj.app.ui.sort.Messages
import com.hmelj.app.ui.sort.Sorter
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject

/** Alles, was die ganze App teilt. Entsteht erst beim ersten Zugriff. */
class HmeljApplication : Application() {
    /** Für Arbeit, die eine Seite überdauert. Ein volles Handy darf dabei nicht die App beenden. */
    val scope = CoroutineScope(
        SupervisorJob() + Dispatchers.Default + CoroutineExceptionHandler { _, error ->
            if (error !is SQLiteException) Thread.getDefaultUncaughtExceptionHandler()?.uncaughtException(Thread.currentThread(), error)
        },
    )

    /** In diesem Prozess gab es schon ein Fenster. */
    var windowOpened = false
    val database by lazy { HmeljDatabase.open(this) }
    val mails by lazy { MailRepository(database) }
    val sessions by lazy { SessionStore(this) }
    val prefs by lazy { DevicePrefs(this) }
    val lock by lazy { AppLock(this) }
    val files by lazy { FileStore(this) }
    val sharedFiles by lazy { SharedFiles(this) }
    val remoteImages by lazy { RemoteImages(cacheDir) }
    val link by lazy { ServerLink(sessions) }
    private val gate = AccountGate()
    val loginPauses = LoginPauses()
    val sync by lazy { MailSync(database, link::client, gate, onSynced = { if (sessions.session.value != null) push.notifier.removeDone() }) }
    val content by lazy {
        ContentLoader(database, mails, files, link::client, unmetered = ::isUnmetered, wantsAll = { prefs.download.value == DownloadChoice.ON }, pauses = loginPauses)
    }
    val sender by lazy { OutboxSender(database, link::client, gate, sync::syncAccount, sync::loadRemindersHeld, pauses = loginPauses) }
    val outbox by lazy { Outbox(sender, scope, push.awake, { sync.syncAccount(it) }) { OutboxWorker.schedule(this) } }
    val actions by lazy {
        MailActions(database, jobOf = { sender.jobs[it] }) {
            mails.hurry()
            outbox.queued()
            // Was der Nutzer gerade weggeräumt hat, steht auch in der Benachrichtigung nicht mehr zur Wahl, selbst ohne Netz.
            scope.launch { push.notifier.removeDone() }
        }
    }
    val draftFiles by lazy { DraftFiles(this) }
    val drafts by lazy { Drafts(database, draftFiles) { prefs.heldDrafts } }
    val mailSender by lazy { MailSender(database, drafts, draftFiles, link::client, content::loadNow, content::loadAttachment, pauses = loginPauses) }

    /** Eigener Ausgang für Geschriebenes: Ein großer Anhang soll kein Archivieren aufhalten. */
    val mailOutbox by lazy { Outbox(mailSender, scope, push.awake, ::afterMail) { MailWorker.schedule(this) } }
    val documents by lazy { ComposeDocuments(database, link::client) }
    val savedSearches by lazy { SavedSearches(database, link::client) }
    val serverSearch by lazy { ServerSearch(database, link::client) { sync.syncAccount(it) } }
    val answers by lazy { MailAnswers(database, link::client, { sync.syncAccount(it) }) }
    val outgoing by lazy { Outgoing(this) }
    val messages by lazy { Messages(scope, getSystemService(AccessibilityManager::class.java)) }
    val sorter by lazy { Sorter(this) }
    val offline by lazy { OfflineStatusReader(database, files) }
    val downloads by lazy { Downloads(this, prefs) }
    val live by lazy {
        LiveConnection(database, sessions, link, sync, content, connectivity, Build.MODEL, "hmelj-android/${BuildConfig.VERSION_NAME}", push.events)
    }
    val push by lazy { Push(this) }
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
        OldApp(this, sessions, push.prefs).moveIn()
        Goodbye.resume(this)
        scope.launch { live.run() }
        scope.launch { outbox.run() }
        scope.launch { mailOutbox.run() }
        // Der Server ist wieder da: Was wartet, geht gleich hinaus.
        scope.launch {
            live.connected.collect {
                if (!it) return@collect
                learnUser()
                retryOutbox()
                withDatabaseErrors({ }) { documents.refresh(maxAge = ComposeDocuments.AGE_MS) }
            }
        }
        val process = ProcessLifecycleOwner.get()
        process.lifecycleScope.launch(Dispatchers.Default) {
            process.repeatOnLifecycle(Lifecycle.State.STARTED) {
                try {
                    live.hold(LiveReason.VISIBLE)
                    // Hier darf der Dienst immer starten, auch wenn Android ihn vorher beendet hat.
                    push.update()
                    if (prefs.download.value == DownloadChoice.ON && offline.read().missing > 0) downloads.resume()
                    awaitCancellation()
                } finally {
                    live.release(LiveReason.VISIBLE)
                }
            }
        }
    }

    /** Nach dem Umstieg von der früheren App fehlt der Name: Die Sitzung stammt aus ihrer Webansicht. */
    internal suspend fun learnUser() {
        val session = sessions.session.value?.takeIf { it.username.isEmpty() && !it.expired } ?: return
        val info = (link.client()?.get("api/session", SessionInfo.serializer()) as? ServerResult.Success)?.value ?: return
        sessions.update { now -> if (now.cookies.isEmpty() || now.server != session.server) now else if (info.loggedIn == true) now.copy(username = info.username) else now.copy(expired = true) }
    }

    /** „Jetzt versuchen“, ohne eine Wartezeit abzuwarten. */
    suspend fun retryOutbox(asked: Boolean = false) {
        if (asked) loginPauses.clear()
        database.outbox().retryNow()
        outbox.kick()
        database.drafts().retryNow()
        mailOutbox.kick()
    }

    /** Nach dem Senden oder Sichern: Gesendet, Entwürfe und die Listen darum haben sich geändert. */
    suspend fun afterMail(accountId: String) {
        sync.syncAccount(accountId)
        withDatabaseErrors({ }) { documents.refresh(ComposeDocuments.MOVING) }
    }

    /** „Weiter laden“: Auch was sich zuletzt nicht laden ließ, kommt sofort noch einmal dran. */
    fun startDownloads() {
        scope.launch {
            database.mails().retryEverything()
            downloads.start()
        }
    }

    /** Ändert, was von einem Konto offline liegen soll. Zu viel Geladenes geht gleich, Fehlendes kommt nach. */
    suspend fun setOfflineScope(accountId: String, scope: String) {
        database.accounts().setOfflineScope(accountId, scope)
        val account = database.accounts().byId(accountId) ?: return
        mails.removeBodies(accountId, database.offlineSince(account, System.currentTimeMillis()))
        downloads.resume()
    }

    /** Mit neuen Mails wächst „Nur neueste“ sonst immer weiter. */
    suspend fun removeBeyondScope() {
        for (account in database.accounts().all()) {
            if (account.offlineScope != OfflineScope.ALL) mails.removeBodies(account.id, database.offlineSince(account, System.currentTimeMillis()))
        }
    }

    /** Die neue Sitzung gilt ab jetzt. Bei demselben Benutzer bleibt alles Gespeicherte, die Kontenliste prüft der Abgleich. */
    suspend fun signedIn(new: Session) {
        val old = sessions.session.value
        if (old != null && old.username != new.username) {
            database.accounts().everyone().forEach { ChangeApplier(database).deleteAccount(it.id) }
            database.accounts().deleteDocuments()
            drafts.deleteAll()
            prefs.forgetUser()
            push.prefs.forgetUser()
            Notifier.forgetEverything(this)
        }
        // Woran der alte Zugang gescheitert ist, sagt nichts über den neuen.
        database.mails().retryEverything()
        link.reset()
        sessions.save(if (old == null) new else new.copy(installId = old.installId))
        ssoResult.value = SsoState.Idle
        SyncWorker.schedule(this)
        push.update()
        // Was mit der alten Sitzung liegen blieb.
        outbox.queued()
        mailOutbox.queued()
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
     * Abmelden, auch ohne Netz: Der neue Prozess löscht alles vom Handy, bevor er bei der
     * Anmeldung beginnt. Ab der ersten Zeile gilt es, auch wenn die App dabei beendet wird.
     */
    suspend fun signOut() = withContext(Dispatchers.IO) {
        LocalData.requestDeletion(this@HmeljApplication)
        push.stop()
        getSystemService(JobScheduler::class.java).cancelAll()
        WorkManager.getInstance(this@HmeljApplication).cancelAllWork()
        // Der Server soll die Sitzung und das Gerät vergessen. Antwortet er nicht, holt der nächste Start das Gerät nach. Die Sitzung läuft von selbst ab.
        sessions.session.value?.let { Goodbye.prepare(this@HmeljApplication, it) }
        withTimeoutOrNull(GOODBYE_MS) {
            link.client()?.let { client ->
                sessions.session.value?.deviceToken?.let { if (Goodbye.isOver(client.forgetDevice(it))) Goodbye.done(this@HmeljApplication) }
                client.post("api/logout", JsonObject(emptyMap()), JsonObject.serializer(), JsonObject.serializer())
            }
        }
        startActivity(Intent.makeRestartActivityTask(packageManager.getLaunchIntentForPackage(packageName)!!.component))
        Runtime.getRuntime().exit(0)
    }

    fun isUnmetered(): Boolean =
        connectivity.getNetworkCapabilities(connectivity.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) == true

    private companion object {
        const val GOODBYE_MS = 3_000L
    }
}
