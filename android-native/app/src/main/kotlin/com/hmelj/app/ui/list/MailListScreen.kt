package com.hmelj.app.ui.list

import androidx.activity.compose.BackHandler
import androidx.activity.compose.ReportDrawnWhen
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.FloatingActionButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.paging.LoadState
import androidx.paging.compose.LazyPagingItems
import androidx.paging.compose.collectAsLazyPagingItems
import androidx.paging.compose.itemContentType
import androidx.paging.compose.itemKey
import com.hmelj.app.R
import com.hmelj.app.data.db.ListFilter
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.ui.components.HmeljSnackbar
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.folders.FolderSheet
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.launch

@Composable
fun MailListScreen(viewModel: MailListViewModel, onOpenMail: (Long) -> Unit, onVisible: () -> Unit) {
    val state = viewModel.state.collectAsStateWithLifecycle().value
    val returned by viewModel.returned.collectAsStateWithLifecycle()
    val items = viewModel.items.collectAsLazyPagingItems()
    var foldersOpen by rememberSaveable { mutableStateOf(false) }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var toTop by remember { mutableIntStateOf(0) }
    val notYet: (String) -> Unit = { what ->
        scope.launch {
            snackbar.currentSnackbarData?.dismiss()
            snackbar.showSnackbar("$what kommt in einer späteren Etappe")
        }
    }
    val colors = MaterialTheme.colorScheme

    // Gemessen wird der Start bis zu diesem Augenblick: Die Liste steht auf dem Bildschirm.
    ReportDrawnWhen { items.itemCount > 0 }
    LaunchedEffect(items.itemCount > 0) { if (items.itemCount > 0) onVisible() }

    // Solange die Datenbank noch nicht geantwortet hat, bleibt der leere Hintergrund stehen.
    if (state == null) return Box(Modifier.fillMaxSize().background(colors.background))

    // Zurück führt aus einem Ordner erst zum Posteingang. Ein Kontowechsel ist kein Schritt.
    BackHandler(!state.inInbox) { viewModel.openAccount(state.account?.id) }
    BackHandler(foldersOpen) { foldersOpen = false }

    Column(
        Modifier.fillMaxSize().background(colors.background)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
            .semantics { testTagsAsResourceId = true },
    ) {
        Box(Modifier.weight(1f)) {
            Column(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top))) {
                Header(state, onFilter = viewModel::toggleFilterBar, onMore = { notYet("Mehr") })
                MailList(
                    state, items, returned,
                    onSearch = { notYet("Die Suche") },
                    onFilter = viewModel::toggleFilter,
                    onSubfolders = viewModel::toggleSubfolders,
                    onOpenMail = onOpenMail,
                    onTick = { notYet("Abhaken") },
                    onClearFilters = viewModel::clearFilters,
                    toTop = toTop,
                )
            }
            Column(Modifier.align(Alignment.BottomEnd), horizontalAlignment = Alignment.End) {
                FloatingActionButton(
                    onClick = { notYet("Schreiben") },
                    modifier = Modifier.padding(end = 16.dp, bottom = if (snackbar.currentSnackbarData == null) 16.dp else 0.dp).size(64.dp),
                    shape = RoundedCornerShape(20.dp),
                    containerColor = colors.primary,
                    contentColor = colors.onPrimary,
                    elevation = FloatingActionButtonDefaults.elevation(3.dp, 3.dp, 3.dp, 3.dp),
                ) { Icon(painterResource(R.drawable.ic_compose), contentDescription = "Schreiben", Modifier.size(27.dp)) }
                HmeljSnackbar(snackbar)
            }
            ScrimAndSheet(
                open = foldersOpen,
                onClose = { foldersOpen = false },
            ) {
                FolderSheet(
                    state = state,
                    onOpenFolder = {
                        viewModel.openFolder(it)
                        foldersOpen = false
                    },
                    onOpenAccount = viewModel::openAccount,
                    onOpenAll = { role ->
                        viewModel.openAccount(null, role)
                        foldersOpen = false
                    },
                    onNotYet = notYet,
                )
            }
        }
        AccountBar(
            state,
            foldersOpen = foldersOpen,
            onAccount = { id -> if (id == state.account?.id && state.inInbox) toTop++ else viewModel.openAccount(id) },
            onFolders = { foldersOpen = !foldersOpen },
        )
    }
}

@Composable
private fun ScrimAndSheet(open: Boolean, onClose: () -> Unit, sheet: @Composable () -> Unit) {
    AnimatedVisibility(open, enter = fadeIn(), exit = fadeOut()) {
        Box(
            Modifier.fillMaxSize().background(MaterialTheme.colorScheme.scrim)
                .clickable(interactionSource = null, indication = null, onClickLabel = "Ordner schließen", onClick = onClose),
        )
    }
    AnimatedVisibility(open, enter = slideInVertically { it }, exit = slideOutVertically { it }) {
        Box(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top)).padding(top = 48.dp)) { sheet() }
    }
}

@Composable
private fun Header(state: ListState, onFilter: () -> Unit, onMore: () -> Unit) {
    Row(Modifier.padding(start = 20.dp, top = 4.dp, end = 4.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(
                state.title, Modifier.semantics { heading() },
                style = MaterialTheme.typography.headlineMedium, color = MaterialTheme.colorScheme.onSurface,
                maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            Text(stateLine(state), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        IconAction(R.drawable.ic_filter, if (state.filterOpen) "Filter schließen" else "Filtern", onFilter, active = state.filterOpen || state.filtered)
        IconAction(R.drawable.ic_more, "Mehr", onMore, iconModifier = Modifier.rotate(90f))
    }
}

@Composable
private fun MailList(
    state: ListState,
    items: LazyPagingItems<ListItem>,
    returned: List<MailRow>,
    onSearch: () -> Unit,
    onFilter: (ListFilter) -> Unit,
    onSubfolders: () -> Unit,
    onOpenMail: (Long) -> Unit,
    onTick: () -> Unit,
    onClearFilters: () -> Unit,
    /** Jede Änderung rollt die Liste nach oben. */
    toTop: Int,
) {
    val colors = MaterialTheme.colorScheme
    val dates = remember(LocalDate.now()) { MailDates(LocalDate.now(), ZoneId.systemDefault()) }
    val accounts = remember(state.accounts) { state.accounts.associateBy { it.id } }
    val loaded = items.loadState.refresh is LoadState.NotLoading
    // Jede Ansicht hat ihre eigene Stelle in der Liste.
    key(state.spec) {
        val list: LazyListState = rememberLazyListState()
        var allReturned by rememberSaveable { mutableStateOf(false) }
        val shownReturned = if (allReturned || returned.size <= RETURNED_FOLDED) returned else returned.take(RETURNED_FOLDED)
        LaunchedEffect(toTop) { if (toTop > 0) list.animateScrollToItem(0) }
        LazyColumn(Modifier.fillMaxSize().background(colors.surfaceContainerLow).testTag("mailliste"), state = list) {
            item(key = "suche", contentType = "suche") {
                Column(Modifier.fillMaxWidth().background(colors.background)) {
                    SearchField(state, onSearch)
                    if (state.filterOpen) FilterChips(state, onFilter, onSubfolders)
                }
            }
            if (returned.isNotEmpty()) {
                item(key = "wiederda", contentType = "wiederda") { ReturnedHeading() }
                items(shownReturned, key = { "r${it.id}" }, contentType = { "zurueck" }) { row ->
                    Box(Modifier.background(colors.tertiaryContainer)) {
                        MailRowView(row, dates, accounts[row.accountId].takeIf { state.account == null }, onClick = { onOpenMail(row.id) }, onTick = onTick)
                    }
                }
            }
            if (shownReturned.size < returned.size) {
                item(key = "mehrwiederda") {
                    Text(
                        "${returned.size - shownReturned.size} weitere zeigen",
                        Modifier.fillMaxWidth().background(colors.tertiaryContainer).clickable(role = Role.Button) { allReturned = true }
                            .padding(horizontal = 20.dp, vertical = 14.dp),
                        style = MaterialTheme.typography.labelLarge, color = colors.onTertiaryContainer,
                    )
                }
            }
            if (loaded && items.itemCount == 0) {
                item(key = "leer") { EmptyList(state, onClearFilters, behind = if (returned.isEmpty()) colors.background else colors.tertiaryContainer) }
            }
            items(
                count = items.itemCount,
                key = items.itemKey { if (it is ListItem.Mail) it.row.id else (it as ListItem.Heading).text },
                contentType = items.itemContentType { if (it is ListItem.Mail) "mail" else "tag" },
            ) { index ->
                when (val item = items[index]) {
                    is ListItem.Mail ->
                        MailRowView(item.row, dates, accounts[item.row.accountId].takeIf { state.account == null }, onClick = { onOpenMail(item.row.id) })
                    is ListItem.Heading ->
                        DayHeading(item, behind = if (returned.isEmpty()) colors.background else colors.tertiaryContainer)
                    null -> Unit
                }
            }
            item(key = "ende") { Spacer(Modifier.size(88.dp)) }
        }
    }
}

@Composable
private fun SearchField(state: ListState, onSearch: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.padding(start = 16.dp, top = 2.dp, end = 16.dp, bottom = 12.dp).fillMaxWidth().heightIn(min = 52.dp)
            .clip(RoundedCornerShape(16.dp)).background(colors.surfaceContainerLow)
            .clickable(role = Role.Button, onClick = onSearch).padding(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_search), contentDescription = null, Modifier.size(21.dp), tint = colors.onSurfaceVariant)
        Text(
            state.account?.let { "In ${it.name} suchen" } ?: "In allen Konten suchen",
            style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun FilterChips(state: ListState, onFilter: (ListFilter) -> Unit, onSubfolders: () -> Unit) {
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(PaddingValues(16.dp, 0.dp, 16.dp, 8.dp)),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Chip("Ungelesen", ListFilter.UNREAD in state.filters) { onFilter(ListFilter.UNREAD) }
        Chip("Markiert", ListFilter.FLAGGED in state.filters) { onFilter(ListFilter.FLAGGED) }
        Chip("Mit Anhang", ListFilter.ATTACHMENT in state.filters) { onFilter(ListFilter.ATTACHMENT) }
        if (state.account != null) Chip("Mit Unterordnern", state.withSubfolders, onSubfolders)
    }
}

@Composable
private fun DayHeading(heading: ListItem.Heading, behind: Color) {
    val colors = MaterialTheme.colorScheme
    Box(if (heading.first) Modifier.background(behind) else Modifier) {
        Text(
            heading.text,
            Modifier.fillMaxWidth()
                .background(colors.surfaceContainerLow, if (heading.first) SheetTop else RectangleShape)
                .padding(start = 20.dp, top = 16.dp, end = 20.dp, bottom = 6.dp)
                .semantics { heading() },
            style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant,
        )
    }
}

@Composable
private fun ReturnedHeading() {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.background(colors.background)) {
        Row(
            Modifier.fillMaxWidth().background(colors.tertiaryContainer, SheetTop).padding(start = 20.dp, top = 13.dp, end = 20.dp, bottom = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(painterResource(R.drawable.ic_snooze), contentDescription = null, Modifier.size(16.dp), tint = colors.onTertiaryContainer)
            Text("Wieder da", Modifier.semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = colors.onTertiaryContainer)
            Text("bleibt hier, bis du es abhakst", style = MaterialTheme.typography.bodySmall, color = colors.onTertiaryContainer)
        }
    }
}

@Composable
private fun EmptyList(state: ListState, onClearFilters: () -> Unit, behind: Color) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.background(behind)) {
        Column(
            Modifier.fillMaxWidth().background(colors.surfaceContainerLow, SheetTop).padding(horizontal = 32.dp, vertical = 64.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Icon(painterResource(if (state.inInbox) R.drawable.ic_inbox else R.drawable.ic_folder), null, Modifier.size(40.dp), tint = colors.onSurfaceVariant)
            Text(
                when {
                    state.filtered -> "Keine Mail passt zum Filter"
                    state.inInbox -> "Nichts mehr offen"
                    else -> "Dieser Ordner ist leer"
                },
                style = MaterialTheme.typography.titleLarge, color = colors.onSurface, textAlign = TextAlign.Center,
            )
            if (state.filtered) {
                TextButton(onClick = onClearFilters) { Text("Filter ausschalten", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) }
            }
        }
    }
}

private fun stateLine(state: ListState): String = when {
    state.unread > 0 -> "${state.unread} ungelesen"
    state.syncedAt != null -> "Stand ${STAND.format(Instant.ofEpochMilli(state.syncedAt).atZone(ZoneId.systemDefault()))}"
    else -> "0 ungelesen"
}

private val STAND = DateTimeFormatter.ofPattern("HH:mm")

/** Ab vier zurückgekehrten Mails zeigt der Bereich drei, sonst verdrängt er die Liste. */
private const val RETURNED_FOLDED = 3

private val SheetTop = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)
