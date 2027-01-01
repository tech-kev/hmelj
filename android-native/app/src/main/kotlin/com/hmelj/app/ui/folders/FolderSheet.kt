package com.hmelj.app.ui.folders

import android.content.res.Configuration
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.compose.followUps
import com.hmelj.app.data.compose.scheduledItems
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.mail.snoozedItems
import com.hmelj.app.ui.components.AccountMark
import com.hmelj.app.ui.components.AllAccountsMark
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.list.ListState
import com.hmelj.app.ui.list.openCount
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.settings.number
import com.hmelj.app.ui.theme.tabular
import kotlinx.coroutines.flow.map

/** Ein Ordner mit seiner Tiefe im Baum. */
data class FolderNode(val folder: FolderEntity, val depth: Int, val hasChildren: Boolean, val open: Boolean)

/** Der sichtbare Teil des Baums in der Reihenfolge des Servers. [closed] enthält zugeklappte Pfade. */
fun visibleFolders(folders: List<FolderEntity>, closed: Set<String>): List<FolderNode> {
    val paths = folders.mapTo(HashSet()) { it.path }
    // Fehlt der übergeordnete Ordner (ausgeblendet), rückt der Ordner nach oben, statt zu verschwinden.
    val children = folders.groupBy { folder -> folder.parentPath?.takeIf { it in paths } }
    return buildList {
        fun visit(parent: String?, depth: Int) {
            for (folder in children[parent].orEmpty()) {
                val hasChildren = folder.path in children
                val open = folder.path !in closed
                add(FolderNode(folder, depth, hasChildren, open))
                if (hasChildren && open) visit(folder.path, depth + 1)
            }
        }
        visit(null, 0)
    }
}

/** Das Ordnerblatt über der Kontoleiste. */
@Composable
fun FolderSheet(
    state: ListState,
    onOpenFolder: (FolderEntity) -> Unit,
    onOpenAccount: (String) -> Unit,
    /** Dieselbe Ordnerart aus allen Konten. */
    onOpenAll: (role: String) -> Unit,
    onSettings: () -> Unit,
    onSnoozed: () -> Unit,
    onOutbox: () -> Unit,
    onScheduled: () -> Unit,
    onFollowUps: () -> Unit,
    app: HmeljApplication,
) {
    val colors = MaterialTheme.colorScheme
    var closed by rememberSaveable(state.account?.id) { mutableStateOf(emptyList<String>()) }
    var showHidden by rememberSaveable(state.account?.id) { mutableStateOf(false) }
    val hidden = state.folders.count { it.hidden }
    val nodes = remember(state.folders, closed, showHidden) {
        visibleFolders(state.folders.filter { showHidden || !it.hidden }, closed.toSet())
    }
    val field = key(state.account?.id) { rememberTextFieldState() }
    val search = field.text.toString()
    val snoozed by remember { snoozedItems(app.database).map { it.size } }.collectAsStateWithLifecycle(0)
    val waiting by remember { openCount(app).map { it.count } }.collectAsStateWithLifecycle(0)
    val scheduled by remember { scheduledItems(app.database).map { it.size } }.collectAsStateWithLifecycle(0)
    val unanswered by remember { followUps(app.database).map { it.due.size } }.collectAsStateWithLifecycle(0)
    val views = listOf(
        View(R.drawable.ic_snooze, "Zurückgestellt", snoozed, onSnoozed),
        View(R.drawable.ic_send, "Geplant", scheduled, onScheduled),
        View(R.drawable.ic_bell, "Nachfassen", unanswered, onFollowUps),
        View(R.drawable.ic_outbox, "Postausgang", waiting, onOutbox),
    )
    // Im Querformat ist für die Ordner nur Platz, wenn alles andere in zwei Zeilen passt.
    val low = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    // „Zurückgestellt“ samt Zahl muss in eine halbe Zeile passen, auch bei 360 dp.
    val large = LocalDensity.current.fontScale.let { it >= 1.3f || LocalConfiguration.current.screenWidthDp / it < 340 }
    val hits = remember(search, state.folders) { if (search.isBlank()) null else findFolders(state.folders, search) }
    Column(
        Modifier.fillMaxSize().clip(RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)).background(colors.surfaceContainerLow),
    ) {
        Box(
            Modifier.padding(top = 12.dp, bottom = 4.dp).align(Alignment.CenterHorizontally).size(36.dp, 4.dp)
                .background(colors.onSurfaceVariant.copy(alpha = .5f), RoundedCornerShape(2.dp)),
        )
        Row(Modifier.padding(start = 20.dp, top = 2.dp, end = 4.dp, bottom = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            state.account?.let { AccountMark(it.name, it.color) } ?: AllAccountsMark()
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                Text(state.account?.name ?: "Alle Konten", Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge, color = colors.onSurface)
                Text(
                    state.account?.address ?: if (state.accounts.isEmpty()) "Noch kein Postfach" else "${state.accounts.size} Konten",
                    style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            if (low && state.account != null) FolderSearchField(field, Modifier.weight(1f))
            IconAction(R.drawable.ic_settings, "Einstellungen", onSettings)
        }
        if (hits != null) FolderHits(hits, search, onOpenFolder, Modifier.weight(1f))
        else LazyColumn(Modifier.weight(1f)) {
            item(key = "ansichten") {
                Column(Modifier.padding(horizontal = 8.dp)) {
                    for (pair in views.chunked(if (large) 1 else if (low) 4 else 2)) {
                        Row {
                            for (view in pair) {
                                Row(
                                    Modifier.weight(1f).clip(RoundedCornerShape(14.dp)).clickable(role = Role.Button, onClick = view.onClick)
                                        .heightIn(min = 48.dp).padding(start = 12.dp, end = 4.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(painterResource(view.icon), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
                                    Text(view.label, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
                                    if (view.count > 0) Text(number(view.count), style = MaterialTheme.typography.labelMedium.tabular(), color = colors.onSurfaceVariant)
                                }
                            }
                        }
                    }
                    HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), color = colors.outlineVariant)
                }
            }
            if (state.account == null && state.accounts.isNotEmpty()) {
                item(key = "alle") {
                    Column {
                        SheetLine("Alle Eingänge", { onOpenAll(FolderRole.INBOX) }, selected = state.allRole == FolderRole.INBOX, count = state.unreadByAccount.values.sum()) { SheetIcon(R.drawable.ic_all_inboxes) }
                        SheetLine("Alle gesendeten", { onOpenAll(FolderRole.SENT) }, selected = state.allRole == FolderRole.SENT) { SheetIcon(R.drawable.ic_send) }
                        HorizontalDivider(Modifier.padding(horizontal = 20.dp, vertical = 8.dp), color = colors.outlineVariant)
                    }
                }
                items(state.accounts, key = { it.id }) { account ->
                    SheetLine(account.name, { onOpenAccount(account.id) }, count = state.unreadByAccount[account.id] ?: 0, leads = true) { AccountMark(account.name, account.color) }
                }
            }
            items(nodes, key = { it.folder.id }) { node ->
                FolderLine(
                    node,
                    selected = node.folder.id == state.folder?.id,
                    onOpen = { onOpenFolder(node.folder) },
                    onToggle = { closed = if (node.open) closed + node.folder.path else closed - node.folder.path },
                    menu = { folderMenu(app, node.folder, state.folders) },
                )
            }
            if (hidden > 0) {
                item(key = "ausgeblendet") {
                    SheetLine(
                        if (showHidden) "Ausgeblendete Ordner verbergen" else if (hidden == 1) "1 ausgeblendeter Ordner" else "$hidden ausgeblendete Ordner",
                        { showHidden = !showHidden },
                    ) { SheetIcon(if (showHidden) R.drawable.ic_chevron_up else R.drawable.ic_chevron_down) }
                }
            }
        }
        if (!low && state.account != null) FolderSearchField(field, Modifier.padding(horizontal = 16.dp, vertical = 8.dp).imePadding())
    }
}

private class View(val icon: Int, val label: String, val count: Int, val onClick: () -> Unit)

@Composable
private fun SheetLine(
    label: String, onClick: () -> Unit, selected: Boolean = false, count: Int = 0,
    /** Führt weiter zu den Ordnern eines Kontos. */
    leads: Boolean = false, mark: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.padding(horizontal = 8.dp).fillMaxWidth().clip(RoundedCornerShape(14.dp)).then(if (selected) Modifier.background(colors.primaryContainer) else Modifier)
            .selectable(selected, role = Role.Button, onClick = onClick).heightIn(min = 48.dp).padding(horizontal = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(32.dp), contentAlignment = Alignment.Center) { mark() }
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, fontWeight = if (selected) FontWeight.Bold else null, color = if (selected) colors.onPrimaryContainer else colors.onSurface)
        if (count > 0) Text(number(count), style = MaterialTheme.typography.labelMedium.tabular(), color = if (selected) colors.onPrimaryContainer else colors.onSurfaceVariant)
        if (leads) Icon(painterResource(R.drawable.ic_chevron_right), contentDescription = null, Modifier.size(18.dp), tint = colors.onSurfaceVariant)
    }
}

@Composable
private fun SheetIcon(icon: Int) =
    Icon(painterResource(icon), contentDescription = null, Modifier.size(22.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)

@Composable
private fun FolderLine(node: FolderNode, selected: Boolean, onOpen: () -> Unit, onToggle: () -> Unit, menu: @Composable () -> List<MenuEntry?>) {
    var open by remember { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    val ink = if (selected) colors.onPrimaryContainer else colors.onSurface
    val dim = if (selected) colors.onPrimaryContainer else colors.onSurfaceVariant
    Row(
        Modifier.padding(horizontal = 8.dp).fillMaxWidth().clip(RoundedCornerShape(14.dp))
            .then(if (selected) Modifier.background(colors.primaryContainer) else Modifier)
            .padding(start = (node.depth.coerceAtMost(MAX_INDENT) * 26).dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val folders = "Unterordner von ${node.folder.name}"
        // Der Pfeil ist schmal gezeichnet, seine Tippfläche reicht über das Ordnersymbol.
        val toggle = if (node.hasChildren) {
            Modifier.clickable(
                role = Role.Button, onClickLabel = if (node.open) "Zuklappen" else "Aufklappen", onClick = onToggle,
            ).semantics(mergeDescendants = true) {
                contentDescription = folders
                stateDescription = if (node.open) "aufgeklappt" else "zugeklappt"
            }
        } else {
            // Nur mehr Platz zum Antippen. Vorgelesen wird der Name daneben, nicht noch ein Knopf ohne Namen.
            Modifier.clearAndSetSemantics {}.clickable(role = Role.Button, onClick = onOpen)
        }
        Row(toggle.size(52.dp, 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
                if (node.hasChildren) {
                    Icon(painterResource(if (node.open) R.drawable.ic_chevron_down else R.drawable.ic_chevron_right), contentDescription = null, Modifier.size(17.dp), tint = dim)
                }
            }
            Icon(painterResource(iconOf(node.folder.role)), contentDescription = null, Modifier.size(22.dp), tint = dim)
        }
        Row(
            Modifier.weight(1f).selectable(selected, role = Role.Button, onClick = onOpen).heightIn(min = 48.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                node.folder.name, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, fontWeight = if (selected) FontWeight.Bold else null,
                color = ink, maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            // Bei Entwürfen zählt, wie viele es sind.
            val count = if (node.folder.role == FolderRole.DRAFTS) node.folder.total else node.folder.unread
            if (count > 0) Text(number(count), style = MaterialTheme.typography.labelMedium.tabular(), color = dim)
        }
        Box {
            IconAction(R.drawable.ic_more, "Mehr zu ${node.folder.name}", { open = true }, tint = dim)
            if (open) HmeljMenu(true, { open = false }, menu())
        }
    }
}

fun iconOf(role: String?): Int = when (role) {
    FolderRole.INBOX -> R.drawable.ic_inbox
    FolderRole.ARCHIVE, FolderRole.ALL -> R.drawable.ic_archive
    FolderRole.DRAFTS -> R.drawable.ic_compose
    FolderRole.SENT -> R.drawable.ic_send
    FolderRole.SPAM -> R.drawable.ic_spam
    FolderRole.TRASH -> R.drawable.ic_trash
    else -> R.drawable.ic_folder
}

private const val MAX_INDENT = 5
