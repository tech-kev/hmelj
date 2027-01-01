package com.hmelj.app.ui.mail

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.hmelj.app.R
import com.hmelj.app.data.mail.Invitation
import com.hmelj.app.data.mail.InviteAnswer
import com.hmelj.app.data.mail.MailAnswers
import com.hmelj.app.data.mail.PendingAnswer
import com.hmelj.app.ui.BrowserPage
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.openServer
import com.hmelj.app.ui.sort.DialogButton
import com.hmelj.app.ui.sort.longMoment
import com.hmelj.app.ui.theme.tabular
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull

/** Wann, wo, mit wem, und die drei Antworten. Steht über dem Text der Mail, denn sie ist der Inhalt. */
@Composable
fun InvitationCard(mailId: Long, invitation: Invitation, pending: PendingAnswer?, page: MailPage) {
    val app = page.app
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var more by rememberSaveable { mutableStateOf(false) }
    val run: (suspend () -> Unit) -> Unit = { act ->
        busy = true
        // Gehört der App: Wer die Mail dabei verlässt, erfährt trotzdem, was daraus wurde.
        val work = app.scope.launch { act() }
        scope.launch { work.join(); busy = false }
    }
    val answer: (InviteAnswer, String, Boolean) -> Unit = { choice, comment, tell -> run { app.messages.say(said(choice, app.answers.invitation(mailId, choice, comment, tell))) } }
    Column(
        Modifier.padding(top = 14.dp).fillMaxWidth().background(colors.primaryContainer, MaterialTheme.shapes.medium).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        invitation.kind?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = if (invitation.cancelled) colors.error else colors.onSurface) }
        invitation.whenLines()?.let { (day, time) ->
            Column {
                Text(day, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge.tabular(), color = colors.onSurface)
                if (time != null) Text(time, style = MaterialTheme.typography.titleLarge.tabular(), color = colors.onSurface)
            }
        }
        if (invitation.repeats) Fact(R.drawable.ic_refresh, "Wiederholt sich")
        invitation.location?.ifBlank { null }?.let { Fact(R.drawable.ic_globe, it) }
        people(invitation)?.let { Fact(R.drawable.ic_user, it) }
        if (invitation.moved) {
            val before = when (invitation.calendar?.mine) { "ACCEPTED" -> "zugesagt"; "DECLINED" -> "abgesagt"; "TENTATIVE" -> "mit Vielleicht geantwortet"; else -> null }
            Text("Die Zeit hat sich geändert. Passt es dir noch?" + if (before == null) "" else " Bisher hast du $before.", style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
        }
        val waiting = pending != null && pending.kind == MailAnswers.INVITATION && !busy
        if (waiting) {
            Text("Die Verbindung riss ab. Ob deine Antwort ankam, weiß die App noch nicht.", style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
            TextAction("Nachsehen", { run { if (app.answers.refresh(mailId) != MailAnswers.Outcome.DONE) app.messages.say(NEEDS_CONNECTION) } }, enabled = !page.offline)
        } else if (invitation.canAnswer) {
            val given = InviteAnswer.of(invitation.answered?.action)
            val usable = !page.offline && !busy
            // Ab drei Möglichkeiten passt große Schrift nicht mehr nebeneinander.
            val stacked = LocalDensity.current.fontScale >= 1.3f
            val buttons: @Composable (Modifier) -> Unit = { modifier ->
                for (choice in InviteAnswer.entries) AnswerButton(choice, given, usable, modifier) { if (choice != given) answer(choice, "", true) }
            }
            if (stacked) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { buttons(Modifier.fillMaxWidth()) }
            else Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { buttons(Modifier.weight(1f)) }
            when {
                page.offline -> Text("Geht nur mit Verbindung", style = MaterialTheme.typography.bodySmall, color = colors.onSurface)
                given != null && (invitation.answered?.at ?: 0) > 0 -> Text("${given.done} ${longMoment(invitation.answered!!.at)}", style = MaterialTheme.typography.bodySmall.tabular(), color = colors.onSurface)
            }
            if (!page.offline) TextAction("Mit Nachricht oder ohne Bescheid", { more = true }, enabled = usable)
        }
        invitation.calendarLine?.let { (text, button) ->
            Fact(R.drawable.ic_calendar, text)
            if (button != null) {
                TextAction(
                    button,
                    {
                        run {
                            val result = app.answers.applyInvitation(mailId)
                            app.messages.say(if (result.outcome == MailAnswers.Outcome.DONE) Invitation.outcome(result.filed).ifEmpty { "Erledigt" } else problem(result.outcome))
                        }
                    },
                    enabled = !page.offline && !busy,
                )
            }
        }
        if (invitation.calendar?.event.let { it != null && it != JsonNull }) TextAction("Im Kalender zeigen", { openServer(context, app, BrowserPage.CALENDAR) })
    }
    if (more) AnswerDialog(invitation, onClose = { more = false }, onAnswer = answer)
}

@Composable
private fun AnswerButton(choice: InviteAnswer, given: InviteAnswer?, enabled: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val chosen = choice == given
    // Vor der Antwort lädt die Zusage ein, danach steht gefüllt da, was gilt.
    val filled = chosen || (given == null && choice == InviteAnswer.ACCEPT)
    Button(
        onClick, modifier.heightIn(min = 48.dp).semantics { if (chosen) stateDescription = "Deine Antwort" }, enabled = enabled, shape = MaterialTheme.shapes.small,
        contentPadding = PaddingValues(horizontal = 8.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = if (filled) colors.primary else colors.surfaceContainerLow, contentColor = if (filled) colors.onPrimary else colors.onPrimaryContainer,
            disabledContainerColor = if (chosen) colors.surfaceContainerHighest else Color.Transparent, disabledContentColor = colors.onSurfaceVariant,
        ),
    ) {
        if (chosen) Icon(painterResource(R.drawable.ic_check), contentDescription = null, Modifier.padding(end = 6.dp).size(18.dp))
        Text(choice.label, style = MaterialTheme.typography.labelLarge, textAlign = TextAlign.Center, maxLines = 1)
    }
}

@Composable
private fun Fact(icon: Int, text: String) {
    val colors = MaterialTheme.colorScheme
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Icon(painterResource(icon), contentDescription = null, Modifier.size(20.dp), tint = colors.onSurface)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
    }
}

/** „Eingeladen von Renate Oswald, 14 Personen“, oder bei einer Antwort, wer was geantwortet hat. */
internal fun people(invitation: Invitation): String? {
    if (invitation.method == "REPLY") {
        return invitation.attendees.mapNotNull { guest ->
            val said = when (guest.status) { "ACCEPTED" -> "sagt zu"; "DECLINED" -> "sagt ab"; "TENTATIVE" -> "sagt vielleicht"; else -> return@mapNotNull null }
            "${guest.label} $said"
        }.joinToString("\n").ifEmpty { null }
    }
    val from = invitation.organizer?.label?.ifBlank { null }?.let { "Eingeladen von $it" }
    val count = invitation.attendees.size.takeIf { it > 1 }?.let { "$it Personen" }
    return listOfNotNull(from, count).joinToString(", ").ifEmpty { null }
}

internal fun said(choice: InviteAnswer, result: MailAnswers.Result): String = when (result.outcome) {
    MailAnswers.Outcome.DONE -> listOf("${choice.done}${if (result.flag("sent") == false) ", ohne Bescheid an den Veranstalter" else ""}.", Invitation.outcome(result.filed)).filter { it.isNotEmpty() }.joinToString(" ")
    else -> problem(result.outcome)
}

/** Warum es nicht geklappt hat, für alle drei Arten von Antworten. */
internal fun problem(outcome: MailAnswers.Outcome): String = when (outcome) {
    MailAnswers.Outcome.DONE -> ""
    MailAnswers.Outcome.NEEDS_CONNECTION -> NEEDS_CONNECTION
    MailAnswers.Outcome.REFUSED -> "Das hat nicht geklappt. Der Server hat nichts verschickt."
    MailAnswers.Outcome.UNCLEAR -> "Die Verbindung riss ab. Ob es ankam, ist noch nicht klar."
    MailAnswers.Outcome.GONE -> "Diese Mail gibt es am Server nicht mehr"
}

/** Die selteneren Wege: ein paar Worte dazu, oder die Antwort nur für sich eintragen. */
@Composable
private fun AnswerDialog(invitation: Invitation, onClose: () -> Unit, onAnswer: (InviteAnswer, String, Boolean) -> Unit) {
    val colors = MaterialTheme.colorScheme
    var choice by rememberSaveable { mutableStateOf(InviteAnswer.of(invitation.answered?.action) ?: InviteAnswer.ACCEPT) }
    var comment by rememberSaveable { mutableStateOf("") }
    var tell by rememberSaveable { mutableStateOf(true) }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Einladung beantworten", style = MaterialTheme.typography.titleLarge) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Column(Modifier.selectableGroup()) {
                    for (one in InviteAnswer.entries) {
                        Row(
                            Modifier.fillMaxWidth().selectable(one == choice, role = Role.RadioButton) { choice = one }.heightIn(min = 48.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(one == choice, onClick = null)
                            Text(one.label, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
                        }
                    }
                }
                Row(
                    Modifier.fillMaxWidth().toggleable(tell, role = Role.Switch) { tell = it }.heightIn(min = 56.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(invitation.organizer?.label?.ifBlank { null }?.let { "$it Bescheid geben" } ?: "Dem Veranstalter Bescheid geben", Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
                    Switch(tell, onCheckedChange = null)
                }
                if (tell) OutlinedTextField(comment, { comment = it.take(LONGEST_COMMENT) }, Modifier.fillMaxWidth().padding(top = 8.dp), label = { Text("Nachricht") }, minLines = 2, maxLines = 6)
            }
        },
        confirmButton = { DialogButton(if (tell) "Senden" else "Eintragen") { onClose(); onAnswer(choice, if (tell) comment.trim() else "", tell) } },
        dismissButton = { DialogButton("Abbrechen", onClick = onClose) },
        containerColor = colors.surfaceContainerLow,
    )
}

private const val LONGEST_COMMENT = 4_000
