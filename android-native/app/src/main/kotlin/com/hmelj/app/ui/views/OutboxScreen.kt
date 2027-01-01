package com.hmelj.app.ui.views

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.OutboxEntry
import com.hmelj.app.data.actions.outboxEntries
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.OutboxError
import com.hmelj.app.ui.BrowserPage
import com.hmelj.app.ui.components.ActionButton
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.PageHeader
import com.hmelj.app.ui.components.PageSurface
import com.hmelj.app.ui.components.ProgressBar
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.compose.hasFailed
import com.hmelj.app.ui.openServer
import com.hmelj.app.ui.settings.number
import com.hmelj.app.ui.sort.MessageBar
import com.hmelj.app.ui.sort.SortView
import com.hmelj.app.ui.sort.nameOf
import com.hmelj.app.ui.sort.shortMoment
import com.hmelj.app.ui.theme.tabular
import kotlinx.coroutines.launch

/** Was noch zum Server muss, und was er abgelehnt hat. */
@Composable
fun OutboxScreen(app: HmeljApplication, onBack: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val loaded by remember { outboxEntries(app.database) }.collectAsStateWithLifecycle(null)
    val offline by app.link.offlineSince.collectAsStateWithLifecycle()
    val rejected by remember { app.loginPauses.observe() }.collectAsStateWithLifecycle(emptySet())
    val mails by remember { app.database.drafts().observeSending() }.collectAsStateWithLifecycle(null)
    val scope = rememberCoroutineScope()
    val entries = loaded
    val waiting = entries.orEmpty().filter { !it.failed }
    val failed = entries.orEmpty().filter { it.failed }
    val failedMails = mails.orEmpty().filter { it.hasFailed }
    // Was der Server schon für später hat, steht unter „Geplant“.
    val waitingMails = mails.orEmpty().filter { !it.hasFailed && !(it.state == DraftState.ACCEPTED && it.sendAt != null) }
    val open = waiting.size + waitingMails.size
    val troubled = failed.size + failedMails.size
    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PageHeader(
            "Postausgang", onBack,
            when {
                open > 0 -> countOf(waiting.size, waitingMails.size) + (if (open == 1) " wartet" else " warten") + if (offline != null) " auf den Server" else ""
                troubled > 0 -> countOf(failed.size, failedMails.size) + if (troubled == 1) " hat nicht geklappt" else " haben nicht geklappt"
                else -> null
            },
        )
        PageSurface(Modifier.weight(1f)) {
            if (entries != null && mails != null && open + troubled == 0) EmptyView(R.drawable.ic_check, "Alles erledigt", "Hier steht, was noch auf den Server wartet.")
            else LazyColumn(Modifier.fillMaxSize()) {
                items(failedMails, key = { "m${it.id}" }) { FailedMail(app, it) }
                items(failed, key = { it.key }) { entry ->
                    FailedLine(
                        entry, onUnderstood = { app.scope.launch { app.actions.acknowledge(entry.batch) } },
                        onWayOut = {
                            when (entry.error) {
                                // Der Eintrag geht erst, wenn ein Ordner gewählt ist.
                                OutboxError.FOLDER_GONE -> app.sorter.chooseFolder(entry.mailIds, SortView(), replaces = entry.batch)
                                OutboxError.NO_FOLDER -> openServer(context, app, BrowserPage.FOLDERS)
                                else -> app.scope.launch { app.actions.again(entry.batch) }
                            }
                        },
                    )
                }
                items(waiting, key = { it.key }) { entry ->
                    WaitingLine(entry, paused = entry.accountIds.any { it in rejected }) { app.scope.launch { app.actions.cancel(entry.batch) } }
                }
                items(waitingMails, key = { "m${it.id}" }) { WaitingMail(app, it) }
            }
            MessageBar(app.messages, Modifier.align(Alignment.BottomCenter))
        }
        if (open > 0) {
            val running = waiting.any { it.running } || waitingMails.any { it.state == DraftState.RUNNING }
            Box(Modifier.background(colors.surfaceContainerLow).navigationBarsPadding().padding(horizontal = 16.dp, vertical = 12.dp)) {
                ActionButton(if (running) "Wird versucht …" else "Jetzt versuchen", { scope.launch { app.retryOutbox(asked = true) } }, Modifier.fillMaxWidth(), enabled = !running)
            }
        } else {
            Box(Modifier.fillMaxWidth().background(colors.surfaceContainerLow).navigationBarsPadding())
        }
    }
}

/** „1 Mail“, „2 Aktionen“, „1 Mail und 2 Aktionen“. */
private fun countOf(actions: Int, mails: Int) = listOfNotNull(
    if (mails == 0) null else if (mails == 1) "1 Mail" else "$mails Mails", if (actions == 0) null else if (actions == 1) "1 Aktion" else "$actions Aktionen",
).joinToString(" und ")

@Composable
private fun WaitingLine(entry: OutboxEntry, paused: Boolean, onCancel: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().heightIn(min = 68.dp).padding(start = 20.dp, end = 8.dp), horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(painterResource(iconOf(entry.doing)), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
        Column(Modifier.weight(1f).padding(vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(titleOf(entry), style = MaterialTheme.typography.bodyLarge.tabular(), color = colors.onSurface)
            Text(affected(entry), style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            entry.progress?.let { (done, total) ->
                if (done > 0) {
                    Text("${number(done)} von ${number(total)} erledigt", style = MaterialTheme.typography.bodySmall.tabular(), color = colors.onSurfaceVariant)
                    ProgressBar(done.toFloat() / total, 6.dp, Modifier.padding(top = 4.dp))
                }
            }
            val reason = when {
                paused -> "Der Mailserver lehnt die Anmeldung ab. Es geht weiter, sobald sie wieder gelingt."
                entry.error == OutboxError.PHONE_FULL -> "Das Handy ist voll. Schaffe Platz."
                entry.error == OutboxError.PHONE -> "Auf dem Handy ging dabei etwas schief. Die App versucht es weiter."
                entry.stuck -> "Der Server kommt damit nicht zurecht. Die App versucht es weiter."
                else -> null
            }
            if (reason != null) Text(reason, style = MaterialTheme.typography.bodySmall, color = colors.error)
        }
        // Eine Rücknahme, die schon unterwegs ist, lässt sich nicht zurücknehmen.
        if (!entry.undo) IconAction(R.drawable.ic_close, "${titleOf(entry)} zurücknehmen", onCancel, tint = colors.onSurfaceVariant)
    }
    HorizontalDivider(Modifier.padding(start = 58.dp), color = colors.outlineVariant)
}

@Composable
private fun FailedLine(entry: OutboxEntry, onUnderstood: () -> Unit, onWayOut: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(start = 20.dp, top = 14.dp, end = 16.dp, bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        Icon(painterResource(R.drawable.ic_alert), contentDescription = null, Modifier.size(22.dp), tint = colors.error)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(failedTitle(entry), style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            Text(reasonOf(entry), style = MaterialTheme.typography.bodySmall, color = colors.error)
            Text(nowOf(entry), style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            Row(horizontalArrangement = Arrangement.spacedBy(24.dp)) {
                wayOut(entry)?.let { TextAction(it, onWayOut) }
                TextAction("Verstanden", onUnderstood)
            }
        }
    }
    HorizontalDivider(Modifier.padding(start = 58.dp), color = colors.outlineVariant)
}

fun failedLine(count: Int) = if (count == 1) "1 Aktion hat nicht geklappt" else "$count Aktionen haben nicht geklappt"

fun failedTitle(entry: OutboxEntry): String {
    val name = entry.doing?.let(::nameOf) ?: "Eine Aktion"
    return if (entry.undo) "$name ließ sich nicht zurücknehmen" else "$name hat nicht geklappt"
}

private fun titleOf(entry: OutboxEntry): String {
    val name = entry.doing?.let(::nameOf) ?: "Aktion"
    return when {
        entry.undo -> "$name zurücknehmen"
        entry.doing == Doing.MOVE && entry.targetName != null -> "Verschieben nach „${entry.targetName}“"
        entry.wakeAt != null -> "$name bis ${shortMoment(entry.wakeAt)}"
        else -> name
    }
}

private fun affected(entry: OutboxEntry): String {
    val subject = entry.subject.ifBlank { "Kein Betreff" }
    return when {
        entry.count > 1 -> "${number(entry.count)} Mails, zuerst „$subject“"
        entry.sender.isNotBlank() -> "${entry.sender}: $subject"
        else -> subject
    }
}

private fun reasonOf(entry: OutboxEntry) = when (entry.error) {
    OutboxError.FOLDER_GONE -> entry.targetName?.let { "Den Ordner „$it“ gibt es nicht mehr." } ?: "Den Ordner gibt es nicht mehr."
    OutboxError.NO_FOLDER -> if (entry.doing == Doing.SPAM || entry.doing == Doing.NOT_SPAM) "Das Konto hat keinen Spamordner." else "Das Konto hat keinen Archivordner."
    OutboxError.MOVED -> if (entry.count > 1) "Die Mails liegen inzwischen in einem anderen Ordner." else "Die Mail liegt inzwischen in einem anderen Ordner."
    OutboxError.DELETED_FOR_GOOD -> "Die Mail wurde inzwischen endgültig gelöscht."
    OutboxError.ACCOUNT_GONE -> "Das Konto gibt es nicht mehr."
    OutboxError.EXPIRED -> "Die Aktion hat länger als 30 Tage gewartet."
    OutboxError.UNREADABLE -> "Auf dem Handy ist nicht mehr zu lesen, was sie tun sollte."
    else -> "Der Mailserver hat sie abgelehnt."
}

fun nowOf(entry: OutboxEntry): String = when {
    entry.undo -> "Es bleibt bei dem, was du vorher getan hast."
    entry.error == OutboxError.DELETED_FOR_GOOD || entry.error == OutboxError.ACCOUNT_GONE || entry.error == OutboxError.UNREADABLE -> affected(entry)
    entry.doing == Doing.DELETE_FOR_GOOD -> if (entry.count > 1) "${number(entry.count)} Mails sind noch da." else "„${entry.subject.ifBlank { "Kein Betreff" }}“ ist noch da."
    entry.succeeded > 0 -> "${number(entry.count)} von ${number(entry.count + entry.succeeded)} Mails ${if (entry.count == 1) "ist" else "sind"} wieder wie vorher, die übrigen sind erledigt."
    entry.count > 1 -> "${number(entry.count)} Mails sind wieder wie vorher."
    entry.home != null && entry.doing?.onlyMarks != true -> "„${entry.subject.ifBlank { "Kein Betreff" }}“ liegt wieder in „${entry.home}“."
    else -> "„${entry.subject.ifBlank { "Kein Betreff" }}“ ist wieder wie vorher."
}

/** Was der Nutzer tun kann, null wenn nichts mehr geht. */
private fun wayOut(entry: OutboxEntry): String? = when (entry.error) {
    OutboxError.FOLDER_GONE -> if (entry.mailIds.isEmpty()) null else "Ordner wählen"
    OutboxError.NO_FOLDER -> "Im Browser öffnen"
    OutboxError.DELETED_FOR_GOOD, OutboxError.ACCOUNT_GONE, OutboxError.EXPIRED, OutboxError.UNREADABLE -> null
    // Bestätigt war das Löschen an einem anderen Ort.
    OutboxError.MOVED if entry.doing == Doing.DELETE_FOR_GOOD -> null
    else -> if (entry.undo) null else "Noch einmal"
}

private fun iconOf(doing: Doing?) = when (doing) {
    Doing.ARCHIVE -> R.drawable.ic_archive
    Doing.UNARCHIVE, Doing.NOT_SPAM, Doing.WAKE -> R.drawable.ic_inbox
    Doing.DELETE, Doing.DELETE_FOR_GOOD -> R.drawable.ic_trash
    Doing.MOVE -> R.drawable.ic_move
    Doing.SPAM -> R.drawable.ic_spam
    Doing.READ -> R.drawable.ic_mail_open
    Doing.UNREAD -> R.drawable.ic_unread
    Doing.STAR, Doing.UNSTAR -> R.drawable.ic_star
    Doing.SNOOZE, Doing.RESNOOZE -> R.drawable.ic_snooze
    Doing.RETURNED_DONE -> R.drawable.ic_check
    null -> R.drawable.ic_outbox
}
