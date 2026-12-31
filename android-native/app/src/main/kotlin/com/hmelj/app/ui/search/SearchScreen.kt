package com.hmelj.app.ui.search

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.paging.LoadState
import androidx.paging.compose.LazyPagingItems
import androidx.paging.compose.collectAsLazyPagingItems
import androidx.paging.compose.itemKey
import com.hmelj.app.R
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.ui.components.HmeljSnackbar
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.list.Chip
import com.hmelj.app.ui.list.ChoiceChip
import com.hmelj.app.ui.list.MailDates
import com.hmelj.app.ui.list.MailRowView
import com.hmelj.app.ui.list.RowHit
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.settings.number
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.launch

@Composable
fun SearchScreen(viewModel: SearchViewModel, onBack: () -> Unit, onOpenMail: (Long) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val text by viewModel.text.collectAsStateWithLifecycle()
    val scope by viewModel.scope.collectAsStateWithLifecycle()
    val recent by viewModel.recent.collectAsStateWithLifecycle()
    val count by viewModel.count.collectAsStateWithLifecycle()
    val missing by viewModel.missing.collectAsStateWithLifecycle()
    val hits = viewModel.hits.collectAsLazyPagingItems()
    val snackbar = remember { SnackbarHostState() }
    val coroutines = rememberCoroutineScope()
    val notYet: (String) -> Unit = { what ->
        coroutines.launch {
            snackbar.currentSnackbarData?.dismiss()
            snackbar.showSnackbar("$what kommt in einer späteren Etappe")
        }
    }
    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Top))) {
        SearchField(text, scope, viewModel, onBack)
        Filters(scope, viewModel, notYet)
        Box(Modifier.weight(1f).background(colors.surfaceContainerLow, RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)).clip(RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp))) {
            if (SearchViewModel.wordsOf(text).isEmpty()) Recent(recent, viewModel::type)
            else Hits(hits, count, missing, scope, viewModel, notYet, onOpen = { viewModel.remember(); onOpenMail(it) })
            HmeljSnackbar(snackbar, Modifier.align(Alignment.BottomCenter).windowInsetsPadding(WindowInsets.navigationBars).imePadding())
        }
    }
}

@Composable
private fun SearchField(text: String, scope: SearchScope, viewModel: SearchViewModel, onBack: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val focus = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    // Nur beim ersten Mal: Wer aus einem Treffer zurückkommt, will die Liste sehen und nicht die Tastatur.
    var asked by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        if (!asked) focus.requestFocus()
        asked = true
    }
    // Das Feld behält seine Schreibmarke, auch wenn der Text von „Zuletzt gesucht“ kommt.
    var value by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue(text, TextRange(text.length))) }
    if (value.text != text) value = TextFieldValue(text, TextRange(text.length))
    val hint = scope.account?.let { "In ${it.name} suchen" } ?: "In allen Konten suchen"
    Row(
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().heightIn(min = 52.dp).background(colors.surfaceContainerLow, MaterialTheme.shapes.medium)
            .border(2.dp, colors.primary, MaterialTheme.shapes.medium).padding(horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconAction(R.drawable.ic_arrow_left, "Zurück", onBack)
        Box(Modifier.weight(1f)) {
            if (value.text.isEmpty()) Text(hint, style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            BasicTextField(
                value,
                {
                    value = it
                    viewModel.type(it.text)
                },
                Modifier.fillMaxWidth().focusRequester(focus).semantics { contentDescription = hint }, singleLine = true,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), cursorBrush = SolidColor(colors.primary),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions {
                    viewModel.remember()
                    focusManager.clearFocus()
                },
            )
        }
        if (text.isNotEmpty()) IconAction(R.drawable.ic_close, "Leeren", { viewModel.type(""); focus.requestFocus() })
    }
}

@Composable
private fun Filters(scope: SearchScope, viewModel: SearchViewModel, onNotYet: (String) -> Unit) {
    var accountsOpen by remember { mutableStateOf(false) }
    var foldersOpen by remember { mutableStateOf(false) }
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(PaddingValues(16.dp, 0.dp, 16.dp, 8.dp)), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box {
            ChoiceChip(scope.account?.name ?: "Alle Konten", scope.account != null) { accountsOpen = true }
            HmeljMenu(
                accountsOpen, { accountsOpen = false },
                listOf(MenuEntry(R.drawable.ic_all_inboxes, "Alle Konten") { viewModel.chooseAccount(null) }) +
                    scope.accounts.map { account -> MenuEntry(R.drawable.ic_inbox, account.name, account.address) { viewModel.chooseAccount(account.id) } },
            )
        }
        if (scope.account != null) {
            Box {
                ChoiceChip(scope.folder?.name ?: "Alle Ordner", scope.folder != null) { foldersOpen = true }
                HmeljMenu(
                    foldersOpen, { foldersOpen = false },
                    listOf(MenuEntry(R.drawable.ic_all_inboxes, "Alle Ordner") { viewModel.chooseFolder(null) }) +
                        scope.folders.map { folder ->
                            // Gleichnamige Ordner unterscheidet nur ihr Weg.
                            MenuEntry(R.drawable.ic_folder, folder.name, folder.parentPath?.takeIf { it.isNotEmpty() }) { viewModel.chooseFolder(folder.id) }
                        },
                )
            }
        }
        Chip("Ungelesen", scope.unread, viewModel::toggleUnread)
        Chip("Mit Anhang", scope.withAttachment, viewModel::toggleAttachment)
        ChoiceChip("Von", false) { onNotYet("Die Suche nach Absender") }
        ChoiceChip("Zeitraum", false) { onNotYet("Die Suche nach Zeitraum") }
    }
}

@Composable
private fun Recent(recent: List<String>, onChoose: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    LazyColumn(Modifier.fillMaxSize().imePadding(), contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
        if (recent.isNotEmpty()) {
            item { Text("Zuletzt gesucht", Modifier.padding(start = 20.dp, top = 16.dp, end = 20.dp, bottom = 6.dp).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant) }
        }
        items(recent) { text ->
            Row(
                Modifier.fillMaxWidth().clickable(role = Role.Button) { onChoose(text) }.heightIn(min = 52.dp).padding(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_snooze), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
                Text(text, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun Hits(
    hits: LazyPagingItems<MailRow>, count: SearchCount?, missing: Int, scope: SearchScope, viewModel: SearchViewModel, onNotYet: (String) -> Unit, onOpen: (Long) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val dates = remember(LocalDate.now()) { MailDates(LocalDate.now(), ZoneId.systemDefault()) }
    val accounts = remember(scope.accounts) { scope.accounts.associateBy { it.id } }
    // Zahl und Hervorhebung gehören zu den Wörtern, für die schon Treffer da sind.
    val words = count?.words ?: emptyList()
    val none = count?.hits == 0 && hits.loadState.refresh is LoadState.NotLoading && hits.itemCount == 0
    val list = rememberLazyListState()
    LazyColumn(Modifier.fillMaxSize().imePadding(), state = list, contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
        item(key = "kopf") {
            Row(Modifier.padding(start = 20.dp, top = 6.dp, end = 8.dp).heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    when {
                        count == null -> "Sucht …"
                        none -> ""
                        count.hits > SearchViewModel.MOST_COUNTED -> "Über ${number(SearchViewModel.MOST_COUNTED + 1)} Treffer auf dem Handy"
                        else -> "${number(count.hits)} Treffer auf dem Handy"
                    },
                    Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant,
                )
                if (!none) TextButton(onClick = { onNotYet("Suchen merken") }) { Text("Merken", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) }
            }
        }
        if (none) item(key = "nichts") { Nothing(scope, viewModel::searchEverywhere) }
        items(hits.itemCount, key = hits.itemKey { it.id }) { index -> hits[index]?.let { HitRow(it, words, dates, accounts[it.accountId].takeIf { scope.account == null }, viewModel, onOpen) } }
        if (missing > 0 && count != null) {
            item(key = "server") {
                Row(
                    Modifier.fillMaxWidth().clickable(role = Role.Button) { onNotYet("Die Suche auf dem Server") }.heightIn(min = 60.dp).padding(horizontal = 20.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(painterResource(R.drawable.ic_cloud), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
                    Column {
                        Text("Auf dem Server weitersuchen", style = MaterialTheme.typography.bodyLarge, color = colors.onPrimaryContainer)
                        Text(
                            if (missing == 1) "1 Mail ist noch nicht auf dem Handy" else "${number(missing)} Mails sind noch nicht auf dem Handy",
                            style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun HitRow(row: MailRow, words: List<String>, dates: MailDates, account: AccountEntity?, viewModel: SearchViewModel, onOpen: (Long) -> Unit) {
    val hit by produceState<RowHit?>(null, row.id, words) { value = viewModel.hit(row, words) }
    MailRowView(row, dates, account, onClick = { onOpen(row.id) }, hit = hit)
}

@Composable
private fun Nothing(scope: SearchScope, onEverywhere: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().padding(horizontal = 32.dp, vertical = 48.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(painterResource(R.drawable.ic_search), contentDescription = null, Modifier.size(40.dp), tint = colors.onSurfaceVariant)
        Text("Nichts gefunden", style = MaterialTheme.typography.titleLarge, color = colors.onSurface, textAlign = TextAlign.Center)
        if (scope.narrowed) TextButton(onClick = onEverywhere) { Text("In allen Konten und Ordnern suchen", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer, textAlign = TextAlign.Center) }
    }
}
