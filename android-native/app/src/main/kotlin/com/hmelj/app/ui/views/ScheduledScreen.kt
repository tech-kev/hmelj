package com.hmelj.app.ui.views

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.ScheduledItem
import com.hmelj.app.data.compose.scheduledItems
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.PageHeader
import com.hmelj.app.ui.components.PageSurface
import com.hmelj.app.ui.compose.ComposeAsk
import com.hmelj.app.ui.compose.MAY_STILL_GO
import com.hmelj.app.ui.compose.subjectOf
import com.hmelj.app.ui.compose.troubleOf
import com.hmelj.app.ui.compose.toLine
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.sort.MessageBar
import com.hmelj.app.ui.sort.shortMoment
import com.hmelj.app.ui.theme.tabular

/** Mails, die später hinausgehen, gleich auf welchem Gerät geschrieben. */
@Composable
fun ScheduledScreen(app: HmeljApplication, onBack: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val loaded by remember { scheduledItems(app.database) }.collectAsStateWithLifecycle(null)
    LaunchedEffect(Unit) { withDatabaseErrors({ }) { app.documents.refresh(listOf(Drafts.SCHEDULED)) } }
    val items = loaded
    val waiting = items.orEmpty().count { !it.failed }
    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PageHeader("Geplant", onBack, if (waiting == 0) null else if (waiting == 1) "1 Mail geht später raus" else "$waiting Mails gehen später raus")
        PageSurface(Modifier.weight(1f)) {
            if (items != null && items.isEmpty()) EmptyView(R.drawable.ic_send, "Nichts geplant", "Beim Schreiben findest du „Später senden“ neben dem Sendeknopf.")
            LazyColumn(Modifier.fillMaxSize(), contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
                items(items.orEmpty(), key = { it.key }) { item ->
                    if (!item.failed || item.recalling) ScheduledLine(app, item)
                    else if (item.draft != null) FailedMail(app, item.draft)
                    else if (item.server != null) FailedRow(
                        (if (item.server.state == "unresolved") "Vielleicht nicht gesendet: " else "Nicht gesendet: ") + subjectOf(item.subject),
                        if (item.server.state == "unresolved") "Die Verbindung zum Mailserver riss beim Senden ab. Sieh unter „Gesendet“ nach, bevor du sie noch einmal sendest."
                        else "Der Mailserver hat sie abgelehnt" + item.server.lastError?.ifBlank { null }?.let { ": $it" }.orEmpty().trimEnd('.') + ".",
                        toLine(item.to),
                        listOf("Bearbeiten" to { app.outgoing.editScheduled(item.server, open = true) }, "Noch einmal senden" to { app.outgoing.sendNow(null, item.server.id) }),
                    )
                }
            }
            MessageBar(app.messages, Modifier.align(Alignment.BottomCenter).navigationBarsPadding())
        }
    }
}

@Composable
private fun ScheduledLine(app: HmeljApplication, item: ScheduledItem) {
    val colors = MaterialTheme.colorScheme
    val outgoing = app.outgoing
    var menu by remember { mutableStateOf(false) }
    val edit = { if (item.draft != null) outgoing.editAgain(item.draft.id) else outgoing.editScheduled(item.server!!, open = true) }
    Row(Modifier.fillMaxWidth().heightIn(min = 72.dp).padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(
            Modifier.weight(1f).clickable(enabled = !item.recalling, role = Role.Button, onClickLabel = "Bearbeiten", onClick = edit).padding(start = 20.dp, top = 10.dp, end = 8.dp, bottom = 10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(shortMoment(item.sendAt), style = MaterialTheme.typography.labelMedium.tabular(), color = colors.onSurfaceVariant)
            Text(subjectOf(item.subject), style = MaterialTheme.typography.titleMedium, color = colors.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(toLine(item.to), style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (item.recalling) Text((if (item.draft?.discard == true) "Wird verworfen. " else "Wird zurückgeholt. ") + MAY_STILL_GO, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            (item.draft?.let(::troubleOf) ?: item.recall?.let(::troubleOf))?.let { Text("$it hmelj versucht es weiter.", style = MaterialTheme.typography.bodySmall, color = colors.error) }
            if (item.draft != null && item.draft.state != DraftState.ACCEPTED && !item.recalling) Text("Noch nicht am Server", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        if (!item.recalling) Box {
            IconAction(R.drawable.ic_more, "Mehr zu ${subjectOf(item.subject)}", { menu = true }, iconModifier = Modifier.rotate(90f), tint = colors.onSurfaceVariant)
            HmeljMenu(
                menu, { menu = false },
                listOf(
                    MenuEntry(R.drawable.ic_snooze, "Zeit ändern") { outgoing.ask(ComposeAsk.NewTime(item.subject, item.sendAt, item.draft?.id, item.server?.id)) },
                    MenuEntry(R.drawable.ic_send, "Jetzt senden") { outgoing.sendNow(item.draft, item.server?.id) },
                    MenuEntry(R.drawable.ic_compose, "Bearbeiten", onClick = edit),
                    MenuEntry(R.drawable.ic_close, "Nicht senden", "Bleibt als Entwurf") { if (item.draft != null) outgoing.keepAsDraft(item.draft.id) else outgoing.editScheduled(item.server!!, open = false) },
                ),
            )
        }
    }
    HorizontalDivider(Modifier.padding(start = 20.dp), color = colors.outlineVariant)
}
