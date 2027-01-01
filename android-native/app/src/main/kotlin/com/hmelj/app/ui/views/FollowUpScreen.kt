package com.hmelj.app.ui.views

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.FollowUp
import com.hmelj.app.data.compose.followUps
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.encodePath
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.PageHeader
import com.hmelj.app.ui.components.PageSurface
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.compose.FOLLOW_UP_DAYS
import com.hmelj.app.ui.compose.subjectOf
import com.hmelj.app.ui.compose.toLine
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import com.hmelj.app.ui.sort.MessageBar
import com.hmelj.app.ui.sort.shortMoment
import com.hmelj.app.ui.theme.tabular
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Verschickte Mails, auf die noch niemand geantwortet hat. */
@Composable
fun FollowUpScreen(app: HmeljApplication, onBack: () -> Unit, onOpenMail: (Long) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val loaded by remember { followUps(app.database) }.collectAsStateWithLifecycle(null)
    LaunchedEffect(Unit) { withDatabaseErrors({ }) { app.documents.refresh(listOf(Drafts.FOLLOW_UPS)) } }
    val known = loaded
    // Die verschickte Mail auf dem Handy, sonst ein Satz, warum nicht.
    fun withMail(item: FollowUp, act: (Long) -> Unit) {
        app.scope.launch {
            val id = item.uid?.let { app.database.mails().idAt(item.accountId, item.folder.orEmpty(), it.content) } ?: item.messageId?.let { app.database.mails().idByMessageId(item.accountId, it.trim().removeSurrounding("<", ">")) }
            if (id == null) app.messages.say("Diese Mail ist noch nicht auf dem Handy") else withContext(Dispatchers.Main) { act(id) }
        }
    }
    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PageHeader("Nachfassen", onBack, known?.due?.size?.takeIf { it > 0 }?.let { if (it == 1) "1 Mail ohne Antwort" else "$it Mails ohne Antwort" })
        PageSurface(Modifier.weight(1f)) {
            if (known != null && known.due.isEmpty() && known.upcoming.isEmpty()) {
                EmptyView(R.drawable.ic_bell, "Nichts nachzufassen", "Beim Schreiben kannst du dich erinnern lassen, wenn niemand antwortet.")
            }
            if (known != null) LazyColumn(Modifier.fillMaxSize(), contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
                if (known.due.isNotEmpty()) item(key = "offen") { Heading("Noch keine Antwort") }
                items(known.due, key = { it.id }) { item ->
                    DueLine(item, onOpen = { withMail(item, onOpenMail) }, onAsk = { withMail(item) { app.outgoing.reply(it, all = false, sure = true) } }, onLater = { snooze(app, item, it) }, onDone = { dismiss(app, item, "Erledigt") })
                }
                if (known.upcoming.isNotEmpty()) item(key = "wartet") { Heading("Wartet auf Antwort") }
                items(known.upcoming, key = { it.id }) { item ->
                    Line(item, "Erinnert ${shortMoment(item.dueAt)}", { withMail(item, onOpenMail) }) {
                        IconAction(R.drawable.ic_close, "Nicht mehr erinnern: ${subjectOf(item.subject)}", { dismiss(app, item, "Keine Erinnerung mehr") }, tint = colors.onSurfaceVariant)
                    }
                }
            }
            MessageBar(app.messages, Modifier.align(Alignment.BottomCenter).navigationBarsPadding())
        }
    }
}

private fun snooze(app: HmeljApplication, item: FollowUp, days: Int) = change(app, if (days == 1) "Erinnert dich morgen wieder" else "Erinnert dich in $days Tagen wieder") {
    app.link.client()?.post("api/follow-ups/${encodePath(item.id)}/snooze", JsonObject(mapOf("days" to JsonPrimitive(days))), JsonObject.serializer(), JsonElement.serializer())
}

private fun dismiss(app: HmeljApplication, item: FollowUp, said: String) = change(app, said) { app.link.client()?.delete("api/follow-ups/${encodePath(item.id)}", JsonElement.serializer()) }

/** Die Liste führt nur der Server, offline lässt sich daran nichts ändern. */
private fun change(app: HmeljApplication, said: String, request: suspend () -> ServerResult<JsonElement>?) {
    app.scope.launch {
        withDatabaseErrors({ }) {
            when (request()) {
                is ServerResult.Success -> {
                    app.documents.refresh(listOf(Drafts.FOLLOW_UPS))
                    app.messages.say(said)
                }
                is ServerResult.Rejected -> app.messages.say("Das hat der Server nicht übernommen")
                else -> app.messages.say(NEEDS_CONNECTION)
            }
        }
    }
}

@Composable
private fun Heading(text: String) = Text(
    text, Modifier.padding(start = 20.dp, top = 16.dp, end = 20.dp, bottom = 4.dp).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DueLine(item: FollowUp, onOpen: () -> Unit, onAsk: () -> Unit, onLater: (Int) -> Unit, onDone: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Line(item, "Gesendet ${shortMoment(item.sentAt)}", onOpen, below = {
        FlowRow(Modifier.padding(start = 20.dp), horizontalArrangement = Arrangement.spacedBy(24.dp)) {
            TextAction("Nachfragen", onAsk)
            Box {
                TextAction("Erneut erinnern", { menu = true })
                HmeljMenu(menu, { menu = false }, FOLLOW_UP_DAYS.map { days -> MenuEntry(R.drawable.ic_bell, if (days == 1) "Morgen" else "In $days Tagen") { onLater(days) } })
            }
        }
    }) { IconAction(R.drawable.ic_check, "Erledigt: ${subjectOf(item.subject)}", onDone, tint = MaterialTheme.colorScheme.onSurfaceVariant) }
}

@Composable
private fun Line(item: FollowUp, time: String, onOpen: () -> Unit, below: @Composable () -> Unit = {}, end: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().heightIn(min = 68.dp).padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(
            Modifier.weight(1f).clickable(role = Role.Button, onClickLabel = "Mail öffnen", onClick = onOpen).padding(start = 20.dp, top = 10.dp, end = 8.dp, bottom = 6.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(subjectOf(item.subject), style = MaterialTheme.typography.titleMedium, color = colors.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(toLine(item.to), style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(time, style = MaterialTheme.typography.labelSmall.tabular(), color = colors.onSurfaceVariant)
        }
        end()
    }
    below()
    HorizontalDivider(Modifier.padding(start = 20.dp), color = colors.outlineVariant)
}
