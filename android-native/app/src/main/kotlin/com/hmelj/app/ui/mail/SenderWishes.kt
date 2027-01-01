package com.hmelj.app.ui.mail

import android.net.Uri
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.saveable.rememberSaveable
import com.hmelj.app.data.mail.Left
import com.hmelj.app.data.mail.MailAnswers
import com.hmelj.app.data.mail.MailDetails
import com.hmelj.app.data.mail.WayOut
import com.hmelj.app.ui.sort.DialogButton
import com.hmelj.app.ui.sort.longMoment
import kotlinx.coroutines.launch

/**
 * Vielleicht hat der Nutzer schon am Desktop geantwortet, oder eine abgerissene Anfrage kam doch an.
 * Gefragt wird nur bei Mails, zu denen es etwas zu antworten gibt, und einmal je Öffnen.
 */
@Composable
internal fun KeepAnswersFresh(mailId: Long, known: MailDetails, page: MailPage) {
    val open = known.pending != null || known.newsletter || known.wantsReceipt || known.invited?.canAnswer == true
    LaunchedEffect(mailId, open, page.offline) { if (open && !page.offline) page.app.answers.refresh(mailId) }
}

internal fun sendReceipt(mailId: Long, page: MailPage) {
    if (page.offline) return page.say(NEEDS_CONNECTION)
    page.app.scope.launch {
        val result = page.app.answers.receipt(mailId)
        page.say(if (result.outcome == MailAnswers.Outcome.DONE) "Lesebestätigung gesendet" else problem(result.outcome))
    }
}

/** Abbestellen verrät dem Absender, dass hier jemand liest. Deshalb sagt die App vorher, wohin es geht. */
@Composable
internal fun LeaveDialog(mailId: Long, way: WayOut, left: Left?, page: MailPage, onClose: () -> Unit) {
    // Was beim Öffnen dastand. Kommt der Stand vom Server erst dazu, ist es kein „noch einmal“.
    val again = rememberSaveable { left != null }
    val colors = MaterialTheme.colorScheme
    val where = way.label.ifBlank { "beim Absender" }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Newsletter abbestellen?", style = MaterialTheme.typography.titleLarge) },
        text = {
            Text(
                when {
                    way.method == "post" -> "hmelj meldet dich bei $where ab."
                    way.method == "mail" -> "hmelj schickt eine Abmeldung an $where."
                    way.source == "body" -> "In der Mail steht ein Link zu $where. Dort schließt du das Abbestellen selbst ab."
                    else -> "Es öffnet sich die Seite von $where. Dort schließt du das Abbestellen selbst ab."
                },
                style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant,
            )
        },
        confirmButton = {
            DialogButton(if (way.method == "open") "Seite öffnen" else "Abbestellen") {
                onClose()
                val web = way.http?.let(Uri::parse)?.takeIf { it.scheme == "https" || it.scheme == "http" }
                if (way.method == "open" && web != null) page.onLink(web)
                page.app.scope.launch {
                    val result = page.app.answers.unsubscribe(mailId, again)
                    when {
                        // Ob auf der Seite etwas daraus wurde, weiß niemand.
                        way.method == "open" -> if (web == null) page.say("Der Absender nennt keinen Weg, der funktioniert")
                        result.outcome == MailAnswers.Outcome.DONE -> page.say(if (way.method == "mail") "Abmeldung an $where gesendet" else "Abbestellt bei $where")
                        else -> page.say(problem(result.outcome))
                    }
                }
            }
        },
        dismissButton = { DialogButton("Abbrechen", onClick = onClose) },
        containerColor = colors.surfaceContainerLow,
    )
}

internal fun leftLine(left: Left): String = (if (left.method == "open") "Die Seite war schon offen, " else "Abbestellt ") + longMoment(left.at)
