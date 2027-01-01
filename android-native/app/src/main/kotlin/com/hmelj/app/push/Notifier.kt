package com.hmelj.app.push

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationChannelGroup
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import com.hmelj.app.MainActivity
import com.hmelj.app.R
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.ui.BrowserPage
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Welche Mail oder welchen Ordner der Nutzer mit einer Benachrichtigung öffnen will. */
data class OpenRequest(
    val mailId: Long?, val accountId: String?, val folder: String?, val uid: String?,
    /** Statt einer Mail eine ganze Seite. */
    val page: String? = null,
) {
    companion object {
        const val FOLLOW_UPS = "nachfassen"
        const val SCHEDULED = "geplant"
    }
}

/**
 * Zeichnet die Benachrichtigungen: je Mail eine, nach Konto gruppiert und mit eigenem Kanal,
 * damit sich Ton und Vibration je Konto in Android einstellen lassen. Die Zahl am App-Symbol
 * hängt an einer eigenen stillen Benachrichtigung: Android zählt sonst nur, was gerade in der
 * Leiste liegt, und nicht, was ungelesen ist.
 */
class Notifier(
    private val context: Context, private val db: HmeljDatabase, private val prefs: PushPrefs,
    /** „Betreff und Vorschau zeigen“ ist aus, oder die App-Sperre ist an. */
    private val hidesContent: () -> Boolean = { !prefs.showContent.value },
    private val server: () -> String?,
) : Notices {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val lock = Mutex()

    override suspend fun show(payload: PushPayload, mail: NoticeMail?, quiet: Boolean): Boolean = lock.withLock {
        if (!manager.areNotificationsEnabled()) return false
        val accounts = db.accounts().all()
        val account = accounts.firstOrNull { it.id == payload.accountId }
        val channel = channelFor(payload.kind, account, accounts)
        manager.notify(payload.tag, MAIL_ID, build(payload, mail, account, channel, quiet))
        if (account != null && payload.kind.aboutMail) summarize(account, manager.activeNotifications.count { it.isOf(account.id) }.coerceAtLeast(1))
        val shown = manager.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE
        if (shown) prefs.shownAt(System.currentTimeMillis())
        shown
    }

    private suspend fun build(payload: PushPayload, mail: NoticeMail?, account: AccountEntity?, channel: String, quiet: Boolean): Notification {
        val hidden = hidesContent() && payload.kind != NoticeKind.TEST && payload.kind != NoticeKind.MORE
        val text = textOf(payload, mail, account?.name, hidden)
        val builder = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(context.getColor(R.color.ic_launcher_background))
            .setContentTitle(text.title)
            .setContentText(text.line)
            .setAutoCancel(true)
            .setContentIntent(targetOf(payload, mail))
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setSilent(quiet)
            .setCategory(
                when (payload.kind) {
                    NoticeKind.CALENDAR -> NotificationCompat.CATEGORY_EVENT
                    NoticeKind.FOLLOW_UP, NoticeKind.SCHEDULED, NoticeKind.RETURNED -> NotificationCompat.CATEGORY_REMINDER
                    NoticeKind.SEND_FAILED, NoticeKind.SNOOZE_FAILED -> NotificationCompat.CATEGORY_ERROR
                    else -> NotificationCompat.CATEGORY_EMAIL
                },
            )
        if (text.long != text.line) builder.setStyle(NotificationCompat.BigTextStyle().bigText(text.long))
        // Kommt sie spät, steht da, wann die Mail kam.
        payload.sentAt?.let { builder.setWhen(it).setShowWhen(true) }
        if (account != null) {
            builder.setSubText(account.name)
            // Auf dem Sperrbildschirm zeigt Android die kurze Fassung, wenn der Nutzer das dort so eingestellt hat.
            if (!hidden) builder.setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(
                NotificationCompat.Builder(context, channel).setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(textOf(payload, mail, account.name, hidden = true).title).build(),
            )
        }
        if (account != null && payload.kind.aboutMail) {
            builder.setGroup(groupOf(account.id)).extras.apply {
                putString(ACCOUNT, account.id)
                putString(FOLDER, payload.folder)
                putString(UID, payload.uid)
                putString(KIND, payload.kind.name)
                mail?.let { putLong(MAIL, it.id) }
            }
            for (button in buttonsOf(payload, mail, account, hidden)) builder.addAction(
                NotificationCompat.Action.Builder(0, button.label, press(payload, mail, button))
                    // Auf dem Sperrbildschirm löscht niemand, ohne das Handy zu entsperren.
                    .setAuthenticationRequired(button == NoticeButton.DELETE).build(),
            )
        }
        return builder.build()
    }

    /** Die Knöpfe unter einer einzelnen Mail. Was endgültig wäre oder gar nicht ginge, steht nicht da: Nachfragen kann eine Benachrichtigung nicht. */
    private suspend fun buttonsOf(payload: PushPayload, mail: NoticeMail?, account: AccountEntity, hidden: Boolean): List<NoticeButton> {
        if (payload.kind == NoticeKind.MORE || payload.folder == null || payload.uid == null) return emptyList()
        val here = db.folders().ofAccount(account.id)
        val role = here.firstOrNull { it.path == payload.folder }?.role
        return NoticeButton.entries.filter { button ->
            when (button) {
                NoticeButton.ARCHIVE -> role != FolderRole.ARCHIVE && here.any { it.role == FolderRole.ARCHIVE }
                NoticeButton.READ -> true
                // Ohne zu wissen, um welche Mail es geht, löscht niemand.
                NoticeButton.DELETE -> !hidden && role != FolderRole.TRASH && here.any { it.role == FolderRole.TRASH } && MailActions(db).permanent(listOfNotNull(mail?.id)).isEmpty()
            }
        }
    }

    private fun press(payload: PushPayload, mail: NoticeMail?, button: NoticeButton): PendingIntent = PendingIntent.getBroadcast(
        context, 0,
        Intent(context, NoticeReceiver::class.java).setAction(button.name).setIdentifier(payload.tag)
            .putExtra(TAG, payload.tag).putExtra(ACCOUNT, payload.accountId).putExtra(FOLDER, payload.folder).putExtra(UID, payload.uid)
            .putExtra(MESSAGE_ID, payload.messageId).putExtra(SUBJECT, mail?.subject ?: payload.body.substringBefore('\n')).putExtra(KIND, payload.kind.name)
            .apply { mail?.let { putExtra(MAIL, it.id) } },
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    /** Ab jetzt soll kein Inhalt mehr dastehen: Auch was schon gezeigt wird, nennt nur noch das Konto. */
    suspend fun hideShown() = lock.withLock {
        val accounts = db.accounts().all().associateBy { it.id }
        for (shown in manager.activeNotifications.filter { it.id == MAIL_ID }) {
            val old = shown.notification
            val kind = NoticeKind.entries.firstOrNull { it.name == old.extras.getString(KIND) }
            if (kind == NoticeKind.MORE || old.channelId == OTHER) continue
            // Ohne Art: Nachfassen, Kalender und anderes, das keine Knöpfe hat. Was es war, sagt sein Kanal nicht genau genug.
            val account = accounts[shown.account]
            if (account == null || kind == null) {
                manager.cancel(shown.tag, MAIL_ID)
                continue
            }
            // Ganz neu gebaut statt die alte geändert: So kann kein Feld übrig bleiben, in dem noch Text der Mail steht.
            val builder = Notification.Builder(context, old.channelId)
                .setSmallIcon(R.drawable.ic_notification).setColor(old.color).setContentTitle(hiddenTitle(kind, account.name)).setSubText(account.name)
                .setContentIntent(old.contentIntent).setAutoCancel(true).setCategory(old.category)
                .setGroup(old.group).setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN).setOnlyAlertOnce(true)
                .setWhen(old.`when`).setShowWhen(true)
                .setActions(*old.actions.orEmpty().filter { it.title != NoticeButton.DELETE.label }.toTypedArray())
            builder.extras.apply {
                for (key in listOf(ACCOUNT, FOLDER, UID, KIND)) putString(key, old.extras.getString(key))
                if (old.extras.containsKey(MAIL)) putLong(MAIL, old.extras.getLong(MAIL))
            }
            manager.notify(shown.tag, MAIL_ID, builder.build())
        }
    }

    /** Der Nutzer hat an dieser Benachrichtigung einen Knopf gedrückt. */
    suspend fun handled(tag: String) = lock.withLock {
        val shown = manager.activeNotifications.filter { it.id == MAIL_ID && it.account != null }
        manager.cancel(tag, MAIL_ID)
        val done = shown.filter { it.tag == tag }
        afterRemoving(done, shown - done.toSet(), db.accounts().all().associateBy { it.id })
    }

    private fun targetOf(payload: PushPayload, mail: NoticeMail?): PendingIntent {
        // Den Kalender gibt es nur im Browser.
        val base = server()
        val intent = if (payload.kind == NoticeKind.CALENDAR && base != null) {
            BrowserPage.CALENDAR.intent(base)
        } else {
            Intent(context, MainActivity::class.java).apply {
                // Was eine unbekannte Art mit ihrer Mail meint, weiß diese Fassung nicht.
                if (payload.kind == NoticeKind.OTHER) return@apply
                when (payload.kind) {
                    NoticeKind.FOLLOW_UP -> return@apply putExtra(PAGE, OpenRequest.FOLLOW_UPS).let { }
                    NoticeKind.SCHEDULED -> return@apply putExtra(PAGE, OpenRequest.SCHEDULED).let { }
                    else -> Unit
                }
                payload.accountId?.let { putExtra(ACCOUNT, it) }
                putExtra(FOLDER, payload.folder)
                putExtra(UID, payload.uid)
                mail?.let { putExtra(MAIL, it.id) }
            }
        }
        return pending(intent.setIdentifier(payload.tag))
    }

    private fun pending(intent: Intent): PendingIntent = PendingIntent.getActivity(
        context, 0, intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    /** Der Kopf der Gruppe eines Kontos. Bei einer einzigen Benachrichtigung zeigt Android ihn nicht. */
    private fun summarize(account: AccountEntity, count: Int) {
        val summary = NotificationCompat.Builder(context, channelOf(account.id))
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(context.getColor(R.color.ic_launcher_background))
            .setContentTitle(account.name)
            .setContentText(if (count == 1) "1 neue Mail" else "$count neue Mails")
            .setSubText(account.name)
            .setGroup(groupOf(account.id))
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setSilent(true)
            .setAutoCancel(true)
            .setContentIntent(pending(Intent(context, MainActivity::class.java).putExtra(ACCOUNT, account.id).setIdentifier(groupOf(account.id))))
            .build()
        manager.notify(groupOf(account.id), SUMMARY_ID, summary)
    }

    /** Nimmt weg, was inzwischen gelesen, verschoben oder gelöscht ist, gleich auf welchem Gerät. */
    suspend fun removeDone() = lock.withLock {
        val shown = manager.activeNotifications.filter { it.id == MAIL_ID && it.account != null }
        if (shown.isEmpty()) return@withLock
        val accounts = db.accounts().all().associateBy { it.id }
        val done = shown.filter { it.account !in accounts || isDone(it) }
        done.forEach { manager.cancel(it.tag, MAIL_ID) }
        afterRemoving(done, shown - done.toSet(), accounts)
    }

    /** Der Nutzer liest diese Mail gerade. */
    suspend fun remove(mailId: Long) = lock.withLock {
        val shown = manager.activeNotifications.filter { it.id == MAIL_ID && it.account != null }
        val done = shown.filter { it.notification.extras.getLong(MAIL, -1) == mailId }
        done.forEach { manager.cancel(it.tag, MAIL_ID) }
        if (done.isNotEmpty()) afterRemoving(done, shown - done.toSet(), db.accounts().all().associateBy { it.id })
    }

    private fun afterRemoving(done: List<StatusBarNotification>, left: List<StatusBarNotification>, accounts: Map<String, AccountEntity>) {
        for (id in done.mapNotNullTo(HashSet()) { it.account }) {
            val rest = left.count { it.account == id }
            val account = accounts[id]
            if (rest == 0 || account == null) manager.cancel(groupOf(id), SUMMARY_ID) else summarize(account, rest)
        }
    }

    private suspend fun isDone(shown: StatusBarNotification): Boolean {
        val extras = shown.notification.extras
        val account = shown.account ?: return true
        val folder = extras.getString(FOLDER) ?: return false
        val kind = NoticeKind.entries.firstOrNull { it.name == extras.getString(KIND) }
        if (kind == NoticeKind.MORE) return db.folders().unreadIn(account, folder) == 0
        val id = extras.getLong(MAIL, -1).takeIf { it >= 0 } ?: db.mails().idAt(account, folder, extras.getString(UID) ?: return false) ?: return false
        val state = db.mails().noticeState(id, folder) ?: return true
        // Eine zurückgekehrte war oft schon gelesen. Solange die App „Wieder da“ nicht abgleicht, gilt ihre Meldung, bis die Mail weg ist.
        return !state.present || (kind != NoticeKind.RETURNED && state.seen)
    }

    @Volatile
    private var counted = 0

    /** Nach der Erlaubnis: Die Zahl kam schon vorher an. */
    fun recount() = count(counted)

    override fun count(unread: Int) {
        counted = unread
        if (unread <= 0 || !prefs.showCounter.value || !manager.areNotificationsEnabled()) return manager.cancel(COUNTER_ID)
        manager.createNotificationChannel(
            NotificationChannel(COUNTER, "Zähler am App-Symbol", NotificationManager.IMPORTANCE_MIN).apply {
                description = "Trägt die Zahl der ungelesenen Mails. Ohne sie steht am Symbol keine Zahl."
                setShowBadge(true)
            },
        )
        val counter = NotificationCompat.Builder(context, COUNTER)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(context.getColor(R.color.ic_launcher_background))
            .setContentTitle(if (unread == 1) "1 ungelesene Mail" else "$unread ungelesene Mails")
            .setNumber(unread)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setGroup(COUNTER)
            .setContentIntent(pending(Intent(context, MainActivity::class.java).setIdentifier(COUNTER)))
            .build()
        manager.notify(COUNTER_ID, counter)
    }

    /** Die Benachrichtigung, die Android für den laufenden Dienst verlangt. */
    fun connection(connected: Boolean): Notification {
        manager.createNotificationChannel(
            // Nicht MIN: Dann zeigt Android für den Dienst eine auffälligere eigene.
            NotificationChannel(CONNECTION, "Verbindung zum Server", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Hält hmelj für neue Mails bereit. Du kannst sie ausblenden, neue Mails kommen trotzdem an."
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            },
        )
        val hide = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName).putExtra(Settings.EXTRA_CHANNEL_ID, CONNECTION)
        return NotificationCompat.Builder(context, CONNECTION)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(context.getColor(R.color.ic_launcher_background))
            .setContentTitle(if (connected) "Bereit für neue Mails" else "Wartet auf den Server")
            .setContentIntent(pending(Intent(context, MainActivity::class.java).setIdentifier(CONNECTION)))
            .addAction(0, "Ausblenden", pending(hide))
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setLocalOnly(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
            .build()
    }

    fun showConnection(connected: Boolean) = manager.notify(SERVICE_ID, connection(connected))

    private fun channelFor(kind: NoticeKind, account: AccountEntity?, accounts: List<AccountEntity>): String {
        when (kind) {
            NoticeKind.CALENDAR -> return plain(CALENDAR, "Kalender", "Erinnerungen an Termine")
            NoticeKind.FOLLOW_UP, NoticeKind.SCHEDULED, NoticeKind.SEND_FAILED, NoticeKind.SNOOZE_FAILED ->
                return plain(REMINDERS, "Nachfassen und Geplantes", "Keine Antwort bekommen, oder eine Mail ging nicht raus")
            else -> Unit
        }
        if (account == null) return plain(OTHER, "Sonstiges", "Zum Beispiel die Testbenachrichtigung")
        manager.createNotificationChannelGroup(NotificationChannelGroup(MAIL_GROUP, "Neue Mails"))
        val wanted = accounts.associateBy { channelOf(it.id) }
        manager.notificationChannels.filter { it.id.startsWith(ACCOUNT_CHANNEL) && it.id !in wanted }.forEach { manager.deleteNotificationChannel(it.id) }
        // Gibt es einen schon, ändert Android nur den Namen. Was der Nutzer eingestellt hat, bleibt.
        for ((id, each) in wanted) manager.createNotificationChannel(
            NotificationChannel(id, each.name, NotificationManager.IMPORTANCE_HIGH).apply {
                group = MAIL_GROUP
                enableVibration(true)
                setShowBadge(false)
            },
        )
        return channelOf(account.id)
    }

    private fun plain(id: String, name: String, about: String): String {
        manager.createNotificationChannel(
            NotificationChannel(id, name, NotificationManager.IMPORTANCE_HIGH).apply {
                description = about
                enableVibration(true)
                setShowBadge(false)
            },
        )
        return id
    }

    private val StatusBarNotification.account get() = notification.extras.getString(ACCOUNT)

    private fun StatusBarNotification.isOf(accountId: String) = id == MAIL_ID && account == accountId

    companion object {
        const val SERVICE_ID = 3
        private const val MAIL_ID = 1
        private const val SUMMARY_ID = 2
        private const val COUNTER_ID = 4

        private const val MAIL_GROUP = "mails"
        private const val ACCOUNT_CHANNEL = "konto/"
        private const val COUNTER = "zaehler"
        private const val CONNECTION = "verbindung"
        private const val CALENDAR = "kalender"
        private const val REMINDERS = "erinnerungen"
        private const val OTHER = "sonstiges"

        // Woran eine gezeigte Benachrichtigung, ihr Antippen und ihre Knöpfe die Mail erkennen.
        private const val MAIL = "com.hmelj.app.mail"
        private const val ACCOUNT = "com.hmelj.app.konto"
        private const val FOLDER = "com.hmelj.app.ordner"
        private const val UID = "com.hmelj.app.nummer"
        private const val PAGE = "com.hmelj.app.seite"
        private const val KIND = "com.hmelj.app.art"
        private const val TAG = "com.hmelj.app.kennung"
        private const val MESSAGE_ID = "com.hmelj.app.merkmal"
        private const val SUBJECT = "com.hmelj.app.betreff"

        /** Beim Abmelden: Auch die Namen der Kanäle verraten Konten. */
        fun forgetEverything(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.cancelAll()
            manager.notificationChannels.filter { it.id.startsWith(ACCOUNT_CHANNEL) }.forEach { manager.deleteNotificationChannel(it.id) }
        }

        private fun channelOf(accountId: String) = ACCOUNT_CHANNEL + accountId

        private fun groupOf(accountId: String) = "gruppe/$accountId"

        /** Was der Nutzer angetippt hat. Null: Die App wurde anders geöffnet. */
        fun requestOf(intent: Intent): OpenRequest? {
            intent.getStringExtra(PAGE)?.let { return OpenRequest(null, null, null, null, it) }
            val account = intent.getStringExtra(ACCOUNT) ?: return null
            return OpenRequest(intent.getLongExtra(MAIL, -1).takeIf { it >= 0 }, account, intent.getStringExtra(FOLDER), intent.getStringExtra(UID))
        }

        /** Welchen Knopf der Nutzer gedrückt hat. */
        fun pressOf(intent: Intent): NoticePress? {
            return NoticePress(
                NoticeButton.entries.firstOrNull { it.name == intent.action } ?: return null,
                intent.getStringExtra(TAG) ?: return null,
                intent.getLongExtra(MAIL, -1).takeIf { it >= 0 },
                intent.getStringExtra(ACCOUNT) ?: return null,
                intent.getStringExtra(FOLDER) ?: return null,
                intent.getStringExtra(UID) ?: return null,
                intent.getStringExtra(MESSAGE_ID)?.trim()?.removeSurrounding("<", ">")?.ifEmpty { null },
                intent.getStringExtra(SUBJECT).orEmpty(),
                returned = intent.getStringExtra(KIND) == NoticeKind.RETURNED.name,
            )
        }

        private fun hiddenTitle(kind: NoticeKind, accountName: String?) = when (kind) {
            NoticeKind.CALENDAR -> "Termin"
            NoticeKind.FOLLOW_UP -> "Noch keine Antwort"
            NoticeKind.SCHEDULED -> "Eine geplante Mail braucht dich"
            NoticeKind.RETURNED -> "Wieder da" + accountName?.let { " in $it" }.orEmpty()
            NoticeKind.SEND_FAILED -> "Eine Mail wurde nicht gesendet"
            NoticeKind.SNOOZE_FAILED -> "Eine zurückgestellte Mail kam nicht zurück"
            NoticeKind.OTHER -> "Hinweis von hmelj"
            else -> "Neue Mail" + accountName?.let { " in $it" }.orEmpty()
        }

        class Text(val title: String, val line: String, val long: String)

        /** [hidden]: „Betreff und Vorschau zeigen“ ist aus. */
        fun textOf(payload: PushPayload, mail: NoticeMail?, accountName: String?, hidden: Boolean): Text {
            if (hidden) {
                return Text(hiddenTitle(payload.kind, accountName), "", "")
            }
            if (mail != null) {
                val subject = mail.subject.ifBlank { "Kein Betreff" }.let { if (payload.kind == NoticeKind.RETURNED) "Wieder da: $it" else it }
                return Text(mail.sender, subject, listOf(subject, mail.preview).filter { it.isNotBlank() }.joinToString("\n"))
            }
            // Der Server schreibt „Absender — Konto“ und darunter Betreff und Vorschau. Das Konto steht hier schon in der Unterzeile.
            val title = if (accountName == null) payload.title else payload.title.removeSuffix(" — $accountName")
            return Text(title.ifBlank { "hmelj" }, payload.body.substringBefore('\n'), payload.body)
        }
    }
}
