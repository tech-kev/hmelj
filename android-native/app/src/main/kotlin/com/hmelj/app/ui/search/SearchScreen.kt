package com.hmelj.app.ui.search

import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.paging.LoadState
import androidx.paging.compose.collectAsLazyPagingItems
import androidx.paging.compose.itemKey
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.search.SearchPlan
import com.hmelj.app.data.search.SearchPlanner
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.list.MailDates
import com.hmelj.app.ui.list.MailRowView
import com.hmelj.app.ui.list.RowHit
import com.hmelj.app.ui.settings.number
import com.hmelj.app.ui.sort.MessageBar
import com.hmelj.app.ui.theme.tabular
import java.time.LocalDate
import java.time.ZoneId

@Composable
fun SearchScreen(viewModel: SearchViewModel, app: HmeljApplication, onBack: () -> Unit, onOpenMail: (Long) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val text = viewModel.typed
    val scope by viewModel.scope.collectAsStateWithLifecycle()
    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Top))) {
        SearchField(text, scope, viewModel, onBack)
        SearchFilters(text, scope, viewModel)
        Box(Modifier.weight(1f).background(colors.surfaceContainerLow, RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)).clip(RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp))) {
            if (remember(text) { SearchViewModel.canSearch(text) }) Hits(scope, viewModel, onOpen = { viewModel.remember(); onOpenMail(it) })
            else {
                val saved by viewModel.savedSearches.collectAsStateWithLifecycle()
                val recent by viewModel.recent.collectAsStateWithLifecycle()
                SearchStart(saved, recent, viewModel)
            }
            MessageBar(app.messages, Modifier.align(Alignment.BottomCenter).windowInsetsPadding(WindowInsets.navigationBars).imePadding())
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
    val hint = scope.account?.let { "In ${it.name} suchen" } ?: "In allen Konten suchen"
    Row(
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().heightIn(min = 52.dp).background(colors.surfaceContainerLow, MaterialTheme.shapes.medium)
            .border(2.dp, colors.primary, MaterialTheme.shapes.medium).padding(horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconAction(R.drawable.ic_arrow_left, "Zurück", onBack)
        Box(Modifier.weight(1f)) {
            if (text.isEmpty()) Text(hint, style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            BasicTextField(
                viewModel.input, Modifier.fillMaxWidth().focusRequester(focus).semantics { contentDescription = hint }, lineLimits = TextFieldLineLimits.SingleLine, inputTransformation = viewModel.enteringText,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), cursorBrush = SolidColor(colors.primary),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                onKeyboardAction = {
                    viewModel.remember()
                    focusManager.clearFocus()
                },
            )
        }
        if (text.isNotEmpty()) IconAction(R.drawable.ic_close, "Leeren", { viewModel.type(""); focus.requestFocus() })
    }
}

@Composable
private fun Hits(scope: SearchScope, viewModel: SearchViewModel, onOpen: (Long) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val hits = viewModel.hits.collectAsLazyPagingItems()
    val count by viewModel.count.collectAsStateWithLifecycle()
    val missing by viewModel.missing.collectAsStateWithLifecycle()
    val server by viewModel.server.collectAsStateWithLifecycle()
    val serverHits by viewModel.serverHits.collectAsStateWithLifecycle()
    var keeping by rememberSaveable { mutableStateOf(false) }
    val dates = remember(LocalDate.now()) { MailDates(LocalDate.now(), ZoneId.systemDefault()) }
    val accounts = remember(scope.accounts) { scope.accounts.associateBy { it.id } }
    // Zahl und Hervorhebung gehören zu der Suche, für die schon Treffer da sind.
    val counted = count
    val marks = counted?.plan?.marks.orEmpty()
    val tooLong = counted?.plan?.tooLong == true
    val none = counted?.hits == 0 && hits.loadState.refresh is LoadState.NotLoading && hits.itemCount == 0
    val list = rememberLazyListState()
    LazyColumn(Modifier.fillMaxSize().imePadding(), state = list, contentPadding = WindowInsets.navigationBars.asPaddingValues()) {
        item(key = "kopf") {
            Row(Modifier.padding(start = 20.dp, top = 6.dp, end = 8.dp).heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    when {
                        counted == null -> "Sucht …"
                        none || tooLong || counted.failed -> ""
                        counted.hits > SearchViewModel.MOST_COUNTED -> "Über ${number(SearchViewModel.MOST_COUNTED + 1)} Treffer auf dem Handy"
                        else -> "${number(counted.hits)} Treffer auf dem Handy"
                    },
                    Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.labelMedium.tabular(), color = colors.onSurfaceVariant,
                )
                if (!tooLong) TextButton(onClick = { keeping = true }, Modifier.heightIn(min = 48.dp)) {
                    Icon(painterResource(R.drawable.ic_bookmark), contentDescription = null, Modifier.padding(end = 8.dp).size(20.dp), tint = colors.onPrimaryContainer)
                    Text("Merken", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer)
                }
            }
        }
        if (tooLong) item(key = "zulang") { Instead("Die Suche ist zu lang", "Höchstens ${number(SearchPlanner.MOST_TERMS)} Begriffe und ${number(SearchPlanner.LONGEST)} Zeichen.") }
        else if (counted?.failed == true) item(key = "fehler") { Instead("Die Suche hat nicht geklappt", "Die App versucht es gleich noch einmal.") }
        else if (none) item(key = "nichts") { Nothing(counted.plan, scope, viewModel) }
        else if (!counted?.plan?.unknown.isNullOrEmpty()) item(key = "unbekannt") { UnknownFolders(counted.plan.unknown, Modifier.padding(horizontal = 20.dp, vertical = 4.dp)) }
        items(hits.itemCount, key = hits.itemKey { it.id }) { index -> hits[index]?.let { HitRow(it, marks, dates, accounts[it.accountId].takeIf { scope.account == null }, viewModel, onOpen) } }
        if (counted != null && !tooLong && (missing > 0 || server != null)) serverPart(server, serverHits, missing, viewModel) { HitRow(it, marks, dates, accounts[it.accountId].takeIf { scope.account == null }, viewModel, onOpen) }
    }
    if (keeping) {
        KeepDialog(
            viewModel.toKeep(""), scope.folder?.let { folder -> "${folder.name} (${scope.account?.name.orEmpty()})" } ?: scope.account?.name ?: "allen Konten",
            viewModel.typed.trim().take(SUGGESTED_NAME), onClose = { keeping = false }, onName = viewModel::keep,
        )
    }
}

private const val SUGGESTED_NAME = 60

@Composable
private fun HitRow(row: MailRow, marks: List<String>, dates: MailDates, account: AccountEntity?, viewModel: SearchViewModel, onOpen: (Long) -> Unit) {
    val hit by produceState<RowHit?>(null, row.id, marks) { value = viewModel.hit(row, marks) }
    MailRowView(row, dates, account, onClick = { onOpen(row.id) }, hit = hit)
}

@Composable
private fun UnknownFolders(names: List<String>, modifier: Modifier = Modifier) = Text(
    if (names.size == 1) "Kein Ordner heißt „${names.single()}“" else "Diese Ordner gibt es nicht: ${names.joinToString(", ") { "„$it“" }}",
    modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

@Composable
private fun Instead(title: String, detail: String) = Column(
    Modifier.fillMaxWidth().padding(32.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp),
) {
    Text(title, style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.onSurface, textAlign = TextAlign.Center)
    Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
}

@Composable
private fun Nothing(plan: SearchPlan, scope: SearchScope, viewModel: SearchViewModel) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().padding(horizontal = 32.dp, vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(painterResource(R.drawable.ic_search), contentDescription = null, Modifier.size(40.dp), tint = colors.onSurfaceVariant)
        Text("Nichts gefunden", style = MaterialTheme.typography.titleLarge, color = colors.onSurface, textAlign = TextAlign.Center)
        if (plan.unknown.isNotEmpty()) UnknownFolders(plan.unknown)
        if (scope.account != null || scope.unread || scope.withAttachment) Way("In allen Konten und Ordnern suchen", viewModel::searchEverywhere)
        if (plan.sparesBins) Way("Auch in Papierkorb und Spam suchen") { viewModel.nameFolder("anywhere") }
    }
}

@Composable
private fun Way(label: String, onClick: () -> Unit) =
    TextButton(onClick, Modifier.heightIn(min = 48.dp)) { Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onPrimaryContainer, textAlign = TextAlign.Center) }
