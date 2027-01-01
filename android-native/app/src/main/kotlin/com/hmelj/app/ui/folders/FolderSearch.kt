package com.hmelj.app.ui.folders

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.sync.MailSync
import com.hmelj.app.ui.BrowserPage
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.openServer
import com.hmelj.app.ui.sort.SortSheet
import com.hmelj.app.ui.sort.shortMoment
import com.hmelj.app.ui.theme.HmeljTheme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

/** Ein gefundener Ordner mit dem Weg dorthin. */
data class FolderHit(val folder: FolderEntity, val way: String?)

/** Der Weg zu einem Ordner in Worten: „Rechnungen, 2026“. Null, wenn er ganz oben liegt. */
fun wayTo(folder: FolderEntity, byPath: Map<String, FolderEntity>): String? {
    val names = generateSequence(folder.parentPath?.let(byPath::get)) { above -> above.parentPath?.let(byPath::get) }.take(DEEPEST).map { it.name }.toList()
    return names.asReversed().joinToString(", ").ifEmpty { null }
}

/** Ordner, deren Name oder Weg alle Wörter enthält. Was im Namen steht, kommt zuerst. */
fun findFolders(folders: List<FolderEntity>, search: String): List<FolderHit> {
    val words = search.trim().lowercase().split(' ').filter { it.isNotEmpty() }
    val byPath = folders.associateBy { it.path }
    return folders.map { FolderHit(it, wayTo(it, byPath)) }
        .filter { hit -> words.all { it in hit.folder.name.lowercase() || it in hit.way.orEmpty().lowercase() } }
        .sortedBy { hit ->
            val name = hit.folder.name.lowercase()
            if (words.firstOrNull()?.let(name::startsWith) == true) 0 else if (words.all { it in name }) 1 else 2
        }
}

@Composable
fun FolderSearchField(field: TextFieldState, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Row(
        modifier.fillMaxWidth().heightIn(min = 52.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.medium).padding(start = 16.dp, end = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_search), contentDescription = null, Modifier.size(21.dp), tint = colors.onSurfaceVariant)
        Box(Modifier.weight(1f)) {
            if (field.text.isEmpty()) Text("Ordner finden", style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
            BasicTextField(
                field, Modifier.fillMaxWidth().semantics { contentDescription = "Ordner finden" }, lineLimits = TextFieldLineLimits.SingleLine,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), cursorBrush = SolidColor(colors.primary), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            )
        }
        if (field.text.isNotEmpty()) IconAction(R.drawable.ic_close, "Leeren", { field.clearText() })
    }
}

@Composable
fun FolderHits(hits: List<FolderHit>, search: String, onChoose: (FolderEntity) -> Unit, modifier: Modifier = Modifier) {
    LazyColumn(modifier.fillMaxWidth()) {
        items(hits, key = { it.folder.id }) { FolderHitLine(it, search, onClick = { onChoose(it.folder) }) }
        if (hits.isEmpty()) item {
            Text("Kein Ordner heißt so", Modifier.padding(horizontal = 20.dp, vertical = 24.dp), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
fun FolderHitLine(hit: FolderHit, search: String, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 52.dp).padding(horizontal = 20.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(iconOf(hit.folder.role)), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
        Column(Modifier.weight(1f)) {
            Text(marked(hit.folder.name, search), style = MaterialTheme.typography.bodyLarge, color = colors.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (hit.way != null) Text(marked(hit.way, search), style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun marked(text: String, search: String) = buildAnnotatedString {
    append(text)
    val style = SpanStyle(background = HmeljTheme.colors.mark, color = MaterialTheme.colorScheme.onSurface)
    for (word in search.trim().split(' ').filter { it.isNotEmpty() }) {
        val at = text.indexOf(word, ignoreCase = true)
        if (at >= 0) addStyle(style, at, at + word.length)
    }
}

/** Bis wann dieser Ordner nichts meldet, null wenn er meldet. */
@Composable
fun mutedUntil(app: HmeljApplication, folder: FolderEntity?): Long? {
    val mutes by remember { app.database.accounts().observeDocument(MailSync.FOLDER_MUTES) }.collectAsState(null)
    return remember(mutes, folder?.accountId, folder?.path) {
        val all = mutes?.let { ServerJson.parseToJsonElement(it) as? JsonObject } ?: return@remember null
        ((all[folder?.accountId] as? JsonObject)?.get(folder?.path) as? JsonPrimitive)?.longOrNull?.takeIf { it > System.currentTimeMillis() }
    }
}

/** Drei Punkte an einem Ordner. */
@Composable
fun folderMenu(app: HmeljApplication, folder: FolderEntity, folders: List<FolderEntity>): List<MenuEntry?> {
    val context = LocalContext.current
    val muted = mutedUntil(app, folder)
    val below = MailActions.below(folder, folders)
    return listOfNotNull(
        MenuEntry(R.drawable.ic_mail_open, "Als gelesen markieren") { app.sorter.readAll(listOf(folder.id)) },
        MenuEntry(R.drawable.ic_expand_all, "Mit Unterordnern als gelesen markieren") { app.sorter.readAll(below.toList()) }.takeIf { below.size > 1 },
        if (muted == null) MenuEntry(R.drawable.ic_bell_off, "Benachrichtigungen aus") { app.sorter.show(SortSheet.Mute(folder)) }
        else MenuEntry(R.drawable.ic_bell, "Benachrichtigungen an", "Stumm bis ${shortMoment(muted)}") { app.sorter.mute(folder, null) },
        MenuEntry(R.drawable.ic_trash, if (folder.role == FolderRole.TRASH || folder.role == FolderRole.SPAM) "Leeren" else "Alle Mails löschen") { app.sorter.empty(folder) },
    ) + listOf(null, MenuEntry(R.drawable.ic_globe, "Ordner verwalten", "Im Browser") { openServer(context, app, BrowserPage.FOLDERS) })
}

private const val DEEPEST = 20
