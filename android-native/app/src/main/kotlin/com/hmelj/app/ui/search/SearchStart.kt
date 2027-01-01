package com.hmelj.app.ui.search

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hmelj.app.R
import com.hmelj.app.data.search.SavedSearch
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.settings.number
import com.hmelj.app.ui.sort.DialogButton
import com.hmelj.app.ui.theme.tabular

/** Solange nichts im Feld steht: die gemerkten Suchen, darunter die letzten. */
@Composable
internal fun SearchStart(saved: List<SavedEntry>, recent: List<String>, viewModel: SearchViewModel) {
    val colors = MaterialTheme.colorScheme
    var renaming by rememberSaveable { mutableStateOf<String?>(null) }
    LazyColumn(Modifier.fillMaxSize().imePadding(), contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
        if (saved.isNotEmpty()) item(key = "gemerkt") { Heading("Gemerkt") }
        items(saved, key = { "g${it.search.id}" }) { entry -> SavedLine(entry, { viewModel.open(entry.search) }, { renaming = entry.search.id }, { viewModel.forget(entry.search) }) }
        if (recent.isNotEmpty()) item(key = "zuletzt") { Heading("Zuletzt gesucht") }
        items(recent, key = { "z$it" }) { text ->
            Row(
                Modifier.fillMaxWidth().clickable(role = Role.Button) { viewModel.type(text) }.heightIn(min = 52.dp).padding(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_search), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
                Text(text, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
    saved.firstOrNull { it.search.id == renaming }?.search?.let { search ->
        NameDialog("Suche umbenennen", null, null, search.name, "Umbenennen", onClose = { renaming = null }) { viewModel.rename(search, it) }
    }
}

@Composable
private fun Heading(text: String) = Text(
    text, Modifier.padding(start = 20.dp, top = 16.dp, end = 20.dp, bottom = 6.dp).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

@Composable
private fun SavedLine(entry: SavedEntry, onOpen: () -> Unit, onRename: () -> Unit, onForget: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).clickable(role = Role.Button, onClick = onOpen).heightIn(min = 60.dp).padding(start = 20.dp, top = 6.dp, bottom = 6.dp, end = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(painterResource(R.drawable.ic_bookmark), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
            Column(Modifier.weight(1f)) {
                Text(entry.search.name, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(entry.search.query, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            val unread = entry.unread ?: 0
            if (unread > 0) Text(
                if (unread > SearchViewModel.MOST_COUNTED) "${number(SearchViewModel.MOST_COUNTED)}+" else number(unread),
                Modifier.semantics { contentDescription = "$unread ungelesen" }, style = MaterialTheme.typography.titleMedium.tabular(), color = colors.onSurface,
            )
        }
        Box {
            IconAction(R.drawable.ic_more, "Umbenennen oder entfernen: ${entry.search.name}", { menu = true }, tint = colors.onSurfaceVariant)
            HmeljMenu(menu, { menu = false }, listOf(MenuEntry(R.drawable.ic_compose, "Umbenennen", onClick = onRename), MenuEntry(R.drawable.ic_trash, "Entfernen", "Auch am Desktop", onClick = onForget)))
        }
    }
}

@Composable
internal fun KeepDialog(search: SavedSearch, place: String?, suggested: String, onClose: () -> Unit, onName: (String) -> Unit) = NameDialog(
    "Suche merken", "Sie steht dann oben in der Suche, auch am Desktop.",
    buildString {
        append(search.query)
        if (place != null) append(" in $place")
        if (search.unreadOnly) append(", nur ungelesene")
    },
    suggested, "Merken", onClose, onName,
)

@Composable
private fun NameDialog(title: String, text: String?, detail: String?, suggested: String, button: String, onClose: () -> Unit, onName: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    var name by rememberSaveable { mutableStateOf(suggested) }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (text != null) Text(text, style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
                OutlinedTextField(name, { name = it.take(SavedSearch.LONGEST_NAME) }, Modifier.fillMaxWidth(), label = { Text("Name") }, singleLine = true)
                if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            }
        },
        confirmButton = { DialogButton(button, enabled = name.isNotBlank()) { onName(name.trim()); onClose() } },
        dismissButton = { DialogButton("Abbrechen", onClick = onClose) },
        containerColor = colors.surfaceContainerLow,
    )
}
