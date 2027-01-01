package com.hmelj.app.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.actions.MailAddress
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.withDatabaseErrors
import kotlinx.coroutines.launch

/** Die Knöpfe unter der Benachrichtigung zu einer Mail. */
enum class NoticeButton(val label: String, val doing: Doing) {
    ARCHIVE("Archivieren", Doing.ARCHIVE),
    READ("Gelesen", Doing.READ),
    DELETE("Löschen", Doing.DELETE),
}

/** @param mailId Null, wenn die Mail beim Melden noch nicht auf dem Handy war. */
data class NoticePress(
    val button: NoticeButton, val tag: String, val mailId: Long?, val accountId: String, val folder: String, val uid: String, val messageId: String?, val subject: String, val returned: Boolean,
)

/** Trägt ein, was der Nutzer in der Benachrichtigung gedrückt hat. Ob es Netz gibt, spielt dafür keine Rolle. */
suspend fun MailActions.press(db: HmeljDatabase, press: NoticePress) {
    val doing = press.button.doing
    // Unter der Nummer kann nach dem Neunummerieren eines Ordners eine andere Mail liegen.
    val id = press.mailId?.takeIf { db.mails().byId(it) != null }
        ?: db.mails().idAt(press.accountId, press.folder, press.uid)?.takeIf { press.messageId == null || db.mails().byId(it)?.messageId == press.messageId }
    if (id == null) {
        performUnknown(doing, press.accountId, MailAddress(press.folder, press.uid, messageId = press.messageId), press.subject)
        return
    }
    // Wer sie gelesen hat, für den ist sie auch nicht mehr „Wieder da“.
    if (press.returned && doing == Doing.READ) perform(Doing.RETURNED_DONE, listOf(id))
    perform(doing, listOf(id), listOfNotNull(db.folders().ofAccount(press.accountId).firstOrNull { it.path == press.folder }?.id))
}

/** Nimmt die Knöpfe entgegen, ohne die App zu öffnen. */
class NoticeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val press = Notifier.pressOf(intent) ?: return
        val app = context.applicationContext as HmeljApplication
        if (app.sessions.session.value == null) return
        // Mit App-Sperre löscht nur, wer sie öffnen kann. Der Knopf fehlt dann auch, hier zählt ein noch gezeigter.
        if (press.button == NoticeButton.DELETE && app.lock.enabled.value) return
        val pending = goAsync()
        app.scope.launch {
            try {
                app.push.awake.during {
                    // Erst eintragen, dann wegnehmen: Was noch dasteht, lässt sich noch einmal drücken.
                    withDatabaseErrors({ false }) { true.also { app.actions.press(app.database, press) } }.let { if (it) app.push.notifier.handled(press.tag) }
                }
            } finally {
                pending.finish()
            }
        }
    }
}
