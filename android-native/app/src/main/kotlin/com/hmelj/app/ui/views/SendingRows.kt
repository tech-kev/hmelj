package com.hmelj.app.ui.views

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.sync.LoginPauses
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.compose.MAY_STILL_GO
import com.hmelj.app.ui.compose.failedTitle
import com.hmelj.app.ui.compose.plannedElsewhere
import com.hmelj.app.ui.compose.reasonOf
import com.hmelj.app.ui.compose.subjectOf
import com.hmelj.app.ui.compose.toLine
import com.hmelj.app.ui.compose.troubleOf
import com.hmelj.app.ui.compose.waitingTitle
import com.hmelj.app.ui.theme.tabular

/** Eine Mail, die nicht hinausging. Was sie enthält, ist noch da, und ohne den Nutzer geschieht nichts mehr. */
@Composable
fun FailedMail(app: HmeljApplication, draft: DraftEntity) {
    val outgoing = app.outgoing
    val ways = when {
        draft.state == DraftState.PARTLY -> listOf("Noch einmal an diese" to { outgoing.onlyRejected(draft.id) }, "Verstanden" to { outgoing.understood(draft.id) })
        draft.state == DraftState.UNCLEAR -> listOf("Noch einmal senden" to { outgoing.again(draft.id) }, "Verwerfen" to { outgoing.discard(draft.id) })
        draft.plannedElsewhere -> listOf("Bearbeiten" to { outgoing.editAgain(draft.id) }, "Hier verwerfen" to { outgoing.discard(draft.id, hereOnly = true) })
        draft.error == DraftError.FATE -> listOf("Trotzdem senden" to { outgoing.again(draft.id) }, "Bearbeiten" to { outgoing.editAgain(draft.id) })
        draft.error == DraftError.MAYBE_SENT -> listOf("Bearbeiten" to { outgoing.editAgain(draft.id) }, "Noch einmal senden" to { outgoing.again(draft.id) }, "Verwerfen" to { outgoing.discard(draft.id) })
        draft.error == DraftError.MAIL_SERVER || draft.error == DraftError.REFUSED -> listOf("Bearbeiten" to { outgoing.editAgain(draft.id) }, "Noch einmal senden" to { outgoing.again(draft.id) })
        else -> listOf("Bearbeiten" to { outgoing.editAgain(draft.id) }, "Verwerfen" to { outgoing.discard(draft.id) })
    }
    FailedRow("${failedTitle(draft)}: ${subjectOf(draft.subject)}", reasonOf(draft), toLine(draft.recipientsTo), ways)
}

/** Gescheitertes: Zeichen, was war, warum, was jetzt gilt und die Auswege. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun FailedRow(title: String, reason: String, detail: String, ways: List<Pair<String, () -> Unit>>) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(start = 20.dp, top = 14.dp, end = 16.dp, bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        Icon(painterResource(R.drawable.ic_alert), contentDescription = null, Modifier.size(22.dp), tint = colors.error)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            Text(reason, style = MaterialTheme.typography.bodySmall, color = colors.error)
            Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(24.dp)) { for ((label, act) in ways) TextAction(label, act) }
        }
    }
    HorizontalDivider(Modifier.padding(start = 58.dp), color = colors.outlineVariant)
}

/** Eine Mail im Postausgang. Antippen holt sie zurück in den Editor, das Kreuz zu den Entwürfen. */
@Composable
fun WaitingMail(app: HmeljApplication, draft: DraftEntity) {
    val colors = MaterialTheme.colorScheme
    val recalling = draft.state == DraftState.RECALLING
    Row(Modifier.fillMaxWidth().heightIn(min = 68.dp).padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).then(if (recalling) Modifier else Modifier.clickable(role = Role.Button, onClickLabel = "Weiter bearbeiten") { app.outgoing.editAgain(draft.id) }).padding(start = 20.dp, top = 10.dp, bottom = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(painterResource(if (draft.sendAt == null) R.drawable.ic_send else R.drawable.ic_snooze), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(waitingTitle(draft), style = MaterialTheme.typography.bodyLarge.tabular(), color = colors.onSurface)
                Text("${subjectOf(draft.subject)}, ${toLine(draft.recipientsTo)}", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (draft.error == LoginPauses.CODE) Text("Der Mailserver lehnt die Anmeldung ab. Es geht weiter, sobald sie wieder gelingt.", style = MaterialTheme.typography.bodySmall, color = colors.error)
                troubleOf(draft)?.let { Text("$it hmelj versucht es weiter.", style = MaterialTheme.typography.bodySmall, color = colors.error) }
                if (recalling && !draft.discard) Text(MAY_STILL_GO, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            }
        }
        if (!recalling) IconAction(R.drawable.ic_close, "Nicht senden: ${subjectOf(draft.subject)}", { app.outgoing.keepAsDraft(draft.id) }, tint = colors.onSurfaceVariant)
    }
    HorizontalDivider(Modifier.padding(start = 58.dp), color = colors.outlineVariant)
}
