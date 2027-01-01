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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.mail.SnoozedItem
import com.hmelj.app.data.mail.snoozedItems
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.PageHeader
import com.hmelj.app.ui.components.PageSurface
import com.hmelj.app.ui.components.PersonAvatar
import com.hmelj.app.ui.components.readableAccountColor
import com.hmelj.app.ui.sort.MessageBar
import com.hmelj.app.ui.sort.SortSheet
import com.hmelj.app.ui.sort.dayHeading
import com.hmelj.app.ui.theme.tabular
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** Alles Zurückgestellte, nach dem Tag, an dem es wiederkommt. */
@Composable
fun SnoozedScreen(app: HmeljApplication, onBack: () -> Unit, onOpenMail: (Long) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val loaded by remember { snoozedItems(app.database) }.collectAsStateWithLifecycle(null)
    val accounts by remember { app.database.accounts().observeAll() }.collectAsStateWithLifecycle(emptyList())
    val items = loaded
    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PageHeader("Zurückgestellt", onBack, items?.let { if (it.size == 1) "1 Mail kommt zurück" else "${it.size} Mails kommen zurück" }.takeIf { !items.isNullOrEmpty() })
        PageSurface(Modifier.weight(1f)) {
            if (items != null && items.isEmpty()) EmptyView(R.drawable.ic_snooze, "Nichts zurückgestellt", "Mit der Uhr schickst du eine Mail auf später.")
            if (items != null) LazyColumn(Modifier.fillMaxSize(), contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
                for ((day, group) in items.groupBy { dayHeading(it.wakeAt) }) {
                    item(key = day) {
                        Text(
                            day, Modifier.padding(start = 20.dp, top = 16.dp, end = 20.dp, bottom = 4.dp).semantics { heading() },
                            style = MaterialTheme.typography.labelMedium.tabular(), color = colors.onSurfaceVariant,
                        )
                    }
                    items(group, key = { it.key }) { item ->
                        SnoozedLine(
                            item, accounts.firstOrNull { it.id == item.accountId }.takeIf { accounts.size > 1 },
                            onOpen = { if (item.mailId != null) onOpenMail(item.mailId) else app.messages.say("Diese Mail ist noch nicht auf dem Handy") },
                            onChange = { app.sorter.show(SortSheet.Resnooze(item.subject, item.wakeAt, item.record, item.waiting, item.mailId)) },
                        )
                    }
                }
            }
            MessageBar(app.messages, Modifier.align(Alignment.BottomCenter).navigationBarsPadding())
        }
    }
}

@Composable
private fun SnoozedLine(item: SnoozedItem, account: AccountEntity?, onOpen: () -> Unit, onChange: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val time = CLOCK.format(Instant.ofEpochMilli(item.wakeAt).atZone(ZoneId.systemDefault()))
    Row(Modifier.fillMaxWidth().heightIn(min = 80.dp).padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).clickable(role = Role.Button, onClickLabel = "Mail öffnen", onClick = onOpen).padding(start = 22.dp, top = 8.dp, end = 8.dp, bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PersonAvatar(item.sender, item.address, Modifier.padding(top = 2.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(item.sender, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Normal, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(time, style = MaterialTheme.typography.labelSmall.tabular(), fontWeight = FontWeight.Bold, color = colors.onTertiaryContainer)
                }
                Text(
                    item.subject.ifBlank { "Kein Betreff" }, style = MaterialTheme.typography.bodyMedium, color = if (item.subject.isBlank()) colors.onSurfaceVariant else colors.onSurface,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                if (item.failed) Text("Das Zurückholen hat nicht geklappt. Der Server versucht es weiter.", style = MaterialTheme.typography.bodySmall, color = colors.error)
                else if (account != null) Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(8.dp).background(readableAccountColor(Color(account.color)), RoundedCornerShape(3.dp)))
                    Text(account.name, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                }
            }
        }
        IconAction(R.drawable.ic_snooze, "Zeit ändern oder jetzt zurückholen: ${item.subject}", onChange, tint = colors.onTertiaryContainer)
    }
}

/** Eine leere Übersicht: Symbol, Titel, ein Satz. */
@Composable
fun EmptyView(icon: Int, title: String, text: String) {
    val colors = MaterialTheme.colorScheme
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 32.dp, vertical = 64.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Icon(painterResource(icon), contentDescription = null, Modifier.size(40.dp), tint = colors.onSurfaceVariant)
        Text(title, style = MaterialTheme.typography.titleLarge, color = colors.onSurface, textAlign = TextAlign.Center)
        Text(text, style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

private val CLOCK = DateTimeFormatter.ofPattern("HH:mm")
