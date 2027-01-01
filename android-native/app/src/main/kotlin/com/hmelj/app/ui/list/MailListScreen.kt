package com.hmelj.app.ui.list

import android.content.res.Configuration
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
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
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.FloatingActionButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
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
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.ListFilter
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.SnoozedItem
import com.hmelj.app.data.session.SwipeAction
import com.hmelj.app.data.storage.OfflineStatus
import com.hmelj.app.ui.BrowserPage
import com.hmelj.app.ui.components.ActionButton
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.NoticeBlock
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.folders.FolderSheet
import com.hmelj.app.ui.folders.mutedUntil
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.openServer
import com.hmelj.app.ui.settings.PushNotice
import com.hmelj.app.ui.settings.bytes
import com.hmelj.app.ui.settings.number
import com.hmelj.app.ui.sort.MessageBar
import com.hmelj.app.ui.sort.SortSheet
import com.hmelj.app.ui.sort.SortView
import com.hmelj.app.ui.sort.Wish
import com.hmelj.app.ui.sort.longMoment
import com.hmelj.app.ui.sort.shortMoment
import com.hmelj.app.ui.theme.tabular
import com.hmelj.app.ui.views.failedLine
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Composable
fun MailListScreen(
    viewModel: MailListViewModel, app: HmeljApplication, onOpenMail: (Long, MailListSpec) -> Unit, onSettings: () -> Unit, onOffline: () -> Unit, onSignIn: () -> Unit,
    onSnoozed: () -> Unit, onOutbox: () -> Unit, onScheduled: () -> Unit, onFollowUps: () -> Unit,
    /** Mit dem gezeigten Konto, null bei „Alle“. */
    onSearch: (String?) -> Unit,
    /** Die Seite ist vollständig. Mit Wahr, wenn sie Mails zeigt. */
    onVisible: (list: Boolean) -> Unit,
) {
    val state = viewModel.state.collectAsStateWithLifecycle().value
    val status by viewModel.status.collectAsStateWithLifecycle()
    val refreshing by viewModel.refreshing.collectAsStateWithLifecycle()
    val returned by viewModel.returned.collectAsStateWithLifecycle()
    val items = viewModel.items.collectAsLazyPagingItems()
    var foldersOpen by rememberSaveable { mutableStateOf(false) }
    val selection by viewModel.selection.collectAsStateWithLifecycle()
    val nextReturn by viewModel.nextReturn.collectAsStateWithLifecycle()
    val downloads = app.downloads
    val sorter = app.sorter
    var toTop by remember { mutableIntStateOf(0) }
    val localDrafts by viewModel.localDrafts.collectAsStateWithLifecycle()
    val started by viewModel.started.collectAsStateWithLifecycle()
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current

    // Die Mails können vor der Seite da sein. Ohne sie bliebe der Bildschirm noch leer.
    val full = state != null && items.itemCount > 0
    val answered = full || (state != null && (state.firstLoad || items.loadState.refresh is LoadState.NotLoading))
    LaunchedEffect(full, answered) { if (answered) onVisible(full) }

    // Solange die Datenbank noch nicht geantwortet hat, bleibt der leere Hintergrund stehen.
    if (state == null) return Box(Modifier.fillMaxSize().background(colors.background))

    // Zurück führt aus einem Ordner erst zum Posteingang. Ein Kontowechsel ist kein Schritt.
    BackHandler(!state.inInbox) { viewModel.openAccount(state.account?.id) }
    BackHandler(selection != null) { viewModel.endSelection() }
    BackHandler(foldersOpen) { foldersOpen = false }

    val view = SortView.of(state.spec)
    val selected = selection
    val act: (Doing, List<Long>) -> Unit = { doing, rows -> sorter.perform(Wish(doing, rows, view)) }

    Column(
        Modifier.fillMaxSize().background(colors.background)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
            .semantics { testTagsAsResourceId = true },
    ) {
        Box(Modifier.weight(1f)) {
            Column(if (selected == null) Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top)) else Modifier) {
                if (selected != null) {
                    SelectionHeader(selected, selectionMenu(state) { act(it, selected.rows.toList()) }, onAll = viewModel::selectAll, onEnd = viewModel::endSelection)
                } else {
                    Header(
                        state, status, onFilter = viewModel::toggleFilterBar, onOutbox = onOutbox,
                        listMenu(app, state, onSelect = viewModel::startSelection, onSync = viewModel::refresh),
                    )
                    Notices(state, status, onSignIn, onOffline, onBrowser = { openServer(context, app, BrowserPage.ACCOUNTS) })
                    PushNotice(Modifier.padding(start = 16.dp, end = 16.dp, bottom = 10.dp), ready = !state.firstLoad && status.question == null && !status.expired)
                }
                MailList(
                    state, items, returned, refreshing, viewModel::refresh,
                    onSearch = { onSearch(state.account?.id) },
                    onFilter = viewModel::toggleFilter,
                    onSubfolders = viewModel::toggleSubfolders,
                    onOpenMail = { if (state.role == FolderRole.DRAFTS) app.outgoing.openDraft(it) else onOpenMail(it, state.spec) },
                    onClearFilters = viewModel::clearFilters,
                    toTop = toTop,
                    app = app,
                    selection = selected,
                    onSelect = viewModel::toggleRow,
                    nextReturn = nextReturn,
                    onSnoozed = onSnoozed,
                    localDrafts = localDrafts,
                    started = started.keys,
                )
            }
            Column(Modifier.align(Alignment.BottomEnd), horizontalAlignment = Alignment.End) {
                val message by app.messages.current.collectAsStateWithLifecycle()
                if (selected == null) FloatingActionButton(
                    onClick = { app.outgoing.write(state.account?.id) },
                    modifier = Modifier.padding(end = 16.dp, bottom = if (message == null) 16.dp else 0.dp).size(64.dp),
                    shape = RoundedCornerShape(20.dp),
                    containerColor = colors.primary,
                    contentColor = colors.onPrimary,
                    elevation = FloatingActionButtonDefaults.elevation(3.dp, 3.dp, 3.dp, 3.dp),
                ) { Icon(painterResource(R.drawable.ic_compose), contentDescription = "Schreiben", Modifier.size(27.dp)) }
                if (!foldersOpen) MessageBar(app.messages, Modifier.fillMaxWidth())
                // Unter der Meldung, damit sie weder das Rückgängig noch den Schreiben-Knopf verdeckt.
                if (selected == null) status.question?.let { DownloadQuestion(it, onLoad = downloads::start, onLater = downloads::later, Modifier) }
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
                    onSettings = onSettings,
                    onSnoozed = onSnoozed,
                    onOutbox = onOutbox,
                    onScheduled = onScheduled,
                    onFollowUps = onFollowUps,
                    app = app,
                )
            }
            // Über dem Blatt, sonst sähe man die Antwort auf einen Tipp darin erst nach dem Schließen.
            if (foldersOpen) MessageBar(app.messages, Modifier.align(Alignment.BottomCenter))
        }
        if (selected != null) SelectionBar(selectionActions(state, selected, act, onSnooze = { sorter.show(SortSheet.Snooze(it, view)) }, onMove = { sorter.chooseFolder(it, view) }), enabled = selected.rows.isNotEmpty())
        else AccountBar(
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
                .clickable(interactionSource = null, indication = null, role = Role.Button, onClick = onClose).semantics { contentDescription = "Ordner schließen" },
        )
    }
    AnimatedVisibility(open, enter = slideInVertically { it }, exit = slideOutVertically { it }) {
        Box(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top)).padding(top = if (LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE) 0.dp else 48.dp)) { sheet() }
    }
}

@Composable
private fun Header(state: ListState, status: SyncStatus, onFilter: () -> Unit, onOutbox: () -> Unit, menu: List<MenuEntry?>) {
    var menuOpen by remember { mutableStateOf(false) }
    Row(Modifier.padding(start = 20.dp, top = 4.dp, end = 4.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        // Der ganze Titel ist der Knopf: So wird die Zeile darunter nicht höher und die Liste springt nicht.
        val outbox = if (status.offline || status.waiting > 0 || status.failed > 0) Modifier.clickable(role = Role.Button, onClickLabel = "Postausgang öffnen", onClick = onOutbox) else Modifier
        Column(Modifier.weight(1f).then(outbox)) {
            Text(
                state.title, Modifier.semantics { heading() },
                style = MaterialTheme.typography.headlineMedium, color = MaterialTheme.colorScheme.onSurface,
                maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                if (status.offline) Icon(painterResource(R.drawable.ic_wifi_off), contentDescription = null, Modifier.size(15.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                else if (status.failed > 0) Icon(painterResource(R.drawable.ic_alert), contentDescription = null, Modifier.size(15.dp), tint = MaterialTheme.colorScheme.error)
                Text(stateLine(state, status), style = MaterialTheme.typography.bodySmall.tabular(), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        IconAction(R.drawable.ic_filter, if (state.filterOpen) "Filter schließen" else "Filtern", onFilter, active = state.filterOpen || state.filtered)
        Box {
            IconAction(R.drawable.ic_more, "Mehr", { menuOpen = true }, iconModifier = Modifier.rotate(90f))
            HmeljMenu(menuOpen, { menuOpen = false }, menu)
        }
    }
}

@Composable
private fun MailList(
    state: ListState,
    items: LazyPagingItems<ListItem>,
    returned: List<MailRow>,
    refreshing: Boolean,
    onRefresh: () -> Unit,
    onSearch: () -> Unit,
    onFilter: (ListFilter) -> Unit,
    onSubfolders: () -> Unit,
    onOpenMail: (Long) -> Unit,
    onClearFilters: () -> Unit,
    /** Jede Änderung rollt die Liste nach oben. */
    toTop: Int,
    app: HmeljApplication,
    selection: Selection?,
    onSelect: (MailRow) -> Unit,
    nextReturn: SnoozedItem?,
    onSnoozed: () -> Unit,
    /** Entwürfe, die der Server noch nicht oder nur in einer älteren Fassung hat. */
    localDrafts: List<DraftEntity>,
    /** Mails mit einer angefangenen Antwort. */
    started: Set<Long>,
) {
    val colors = MaterialTheme.colorScheme
    val dates = remember(LocalDate.now()) { MailDates(LocalDate.now(), ZoneId.systemDefault()) }
    val accounts = remember(state.accounts) { state.accounts.associateBy { it.id } }
    val swipeLeft by app.prefs.swipeLeft.collectAsStateWithLifecycle()
    val swipeRight by app.prefs.swipeRight.collectAsStateWithLifecycle()
    val tap = remember { TapGuard() }
    val row: @Composable (MailRow, Color, (() -> Unit)?, Modifier) -> Unit = { row, ground, onTick, modifier ->
        SortableRow(
            if (row.id in started) row.copy(draft = true) else row, dates, accounts[row.accountId].takeIf { state.account == null }, state, app, if (selection == null) swipeLeft else SwipeAction.NONE, if (selection == null) swipeRight else SwipeAction.NONE,
            selection, onSelect, { if (!tap.blocked) onOpenMail(row.id) }, onTick, ground, modifier,
        )
    }
    // Das Blau der Auswahl reicht bis an die Liste, sonst klebte es am Suchfeld.
    val ground = if (selection == null) colors.background else colors.primaryContainer
    val loaded = items.loadState.refresh is LoadState.NotLoading || state.accounts.isEmpty()
    // Jede Ansicht hat ihre eigene Stelle in der Liste.
    key(state.spec) {
        val list: LazyListState = rememberLazyListState()
        var allReturned by rememberSaveable { mutableStateOf(false) }
        val shownReturned = if (allReturned || returned.size <= RETURNED_FOLDED) returned else returned.take(RETURNED_FOLDED)
        LaunchedEffect(toTop) { if (toTop > 0) list.animateScrollToItem(0) }
        PullToRefreshBox(refreshing, onRefresh, Modifier.fillMaxSize()) {
            LazyColumn(Modifier.fillMaxSize().background(colors.surfaceContainerLow).testTag("mailliste").onlyRealTaps(tap, list), state = list) {
                item(key = "suche", contentType = "suche") {
                    Column(Modifier.fillMaxWidth().background(ground)) {
                        SearchField(state, onSearch)
                        if (state.filterOpen) FilterChips(state, onFilter, onSubfolders)
                    }
                }
                if (returned.isNotEmpty()) {
                    item(key = "wiederda", contentType = "wiederda") { ReturnedHeading(behind = ground) }
                    items(shownReturned, key = { "r${it.id}" }, contentType = { "zurueck" }) { mail ->
                        row(mail, colors.tertiaryContainer, { app.sorter.perform(Wish(Doing.RETURNED_DONE, listOf(mail.id), SortView.of(state.spec))) }, Modifier.rowMotion(this))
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
                items(localDrafts, key = { "e${it.id}" }, contentType = { "entwurf" }) { draft ->
                    LocalDraftRow(draft, dates, first = draft == localDrafts.first(), orphan = state.accounts.none { it.id == draft.accountId }) { app.outgoing.edit(draft.id) }
                }
                // Beim ersten Bezug ohne auf die Datenbank zu warten: Dass sie noch nichts hat, meldet Paging nicht immer.
                if (items.itemCount == 0 && state.firstLoad && !state.filtered) {
                    items(PLACEHOLDERS, key = { "platz$it" }, contentType = { "platz" }) { PlaceholderRow(it) }
                } else if (loaded && items.itemCount == 0 && localDrafts.isEmpty() && (returned.isEmpty() || state.filtered)) {
                    item(key = "leer") { EmptyList(state, onClearFilters, nextReturn, onSnoozed, behind = if (returned.isEmpty()) ground else colors.tertiaryContainer) }
                }
                items(
                    count = items.itemCount,
                    key = items.itemKey { if (it is ListItem.Mail) it.row.id else (it as ListItem.Heading).text },
                    contentType = items.itemContentType { if (it is ListItem.Mail) "mail" else "tag" },
                ) { index ->
                    when (val item = items[index]) {
                        is ListItem.Mail -> row(item.row, colors.surfaceContainerLow, null, Modifier.rowMotion(this))
                        is ListItem.Heading ->
                            DayHeading(item, behind = if (returned.isEmpty()) ground else colors.tertiaryContainer, Modifier.rowMotion(this))
                        null -> Unit
                    }
                }
                item(key = "ende") { Spacer(Modifier.size(88.dp)) }
            }
        }
    }
}

/** Ob der Finger gerade wirklich eine Zeile antippt, oder nur die rollende Liste anhält oder anstößt. */
private class TapGuard {
    var blocked = false
}

/** Auch ein Wischen, von dem bei langsamen Bildern nur Anfang und Ende ankommen, ist kein Antippen. */
private fun Modifier.onlyRealTaps(guard: TapGuard, list: LazyListState) = pointerInput(guard, list) {
    var swiped = 0L
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, PointerEventPass.Initial)
        guard.blocked = list.isScrollInProgress || down.uptimeMillis - swiped < FLING_MS
        while (true) {
            val change = awaitPointerEvent(PointerEventPass.Initial).changes.firstOrNull { it.id == down.id } ?: break
            if ((change.position - down.position).getDistance() > viewConfiguration.touchSlop) {
                guard.blocked = true
                swiped = change.uptimeMillis
            }
            if (change.pressed) continue
            // Das Antippen selbst kommt zwischen diesen beiden Durchgängen an.
            awaitPointerEvent(PointerEventPass.Final)
            break
        }
        // TalkBack öffnet ohne Finger.
        guard.blocked = false
    }
}

/** Zeilen rücken in 200 ms nach. Was weggewischt ist, ist schon hinausgeglitten und blendet nicht noch einmal aus. */
private fun Modifier.rowMotion(scope: LazyItemScope) = with(scope) { this@rowMotion.animateItem(fadeInSpec = tween(ROW_MS), placementSpec = tween(ROW_MS), fadeOutSpec = null) }

/** Eine Mailzeile mit allem, was sich mit ihr tun lässt: wischen, auswählen, abhaken. */
@Composable
private fun SortableRow(
    row: MailRow, dates: MailDates, account: AccountEntity?, state: ListState, app: HmeljApplication, left: SwipeAction, right: SwipeAction, selection: Selection?, onSelect: (MailRow) -> Unit,
    onOpen: () -> Unit, onTick: (() -> Unit)?, ground: Color, modifier: Modifier,
) {
    val sorter = app.sorter
    val view = SortView.of(state.spec)
    val run: (SwipeAction) -> Unit = { action ->
        when (action) {
            SwipeAction.ARCHIVE -> sorter.perform(Wish(Doing.ARCHIVE, listOf(row.id), view))
            SwipeAction.DELETE -> sorter.perform(Wish(Doing.DELETE, listOf(row.id), view))
            SwipeAction.READ -> sorter.perform(Wish(if (row.seen) Doing.UNREAD else Doing.READ, listOf(row.id), view, quiet = true))
            SwipeAction.SNOOZE -> sorter.show(SortSheet.Snooze(listOf(row.id), view))
            SwipeAction.NONE -> Unit
        }
    }
    val toLeft = allowedSwipe(left, state.role, state.inArchive)
    val toRight = allowedSwipe(right, state.role, state.inArchive)
    val others = listOf(SwipeAction.ARCHIVE, SwipeAction.DELETE, SwipeAction.SNOOZE, SwipeAction.READ).filter { allowedSwipe(it, state.role, state.inArchive) != SwipeAction.NONE }
        .map { action -> swipeLook(action, row.seen, state.role)!!.label to { run(action) } } +
        ((if (row.flagged) "Markierung entfernen" else "Markieren") to { sorter.perform(Wish(if (row.flagged) Doing.UNSTAR else Doing.STAR, listOf(row.id), view, quiet = true)) })
    // Aus „Ungelesen“ verschwindet, was gelesen ist. Alle anderen Listen behalten die Zeile.
    val leaves: (SwipeAction) -> Boolean = { it == SwipeAction.ARCHIVE || (it == SwipeAction.DELETE && state.role != FolderRole.TRASH) }
    val gestures = RowGestures(selection?.rows?.contains(row.id) == true, selection != null, { onSelect(row) }, others)
    SwipeRow(toLeft, toRight, row.seen, state.role, run, modifier, leaves) {
        MailRowView(row, dates, account, onOpen, onTick.takeIf { selection == null }, showsRecipients = state.showsRecipients && onTick == null, gestures = gestures, ground = ground)
    }
}

private fun selectionActions(state: ListState, selection: Selection, act: (Doing, List<Long>) -> Unit, onSnooze: (List<Long>) -> Unit, onMove: (List<Long>) -> Unit): List<BarAction> {
    val rows = selection.rows.toList()
    return listOfNotNull(
        when {
            state.inArchive -> BarAction(R.drawable.ic_inbox, "Posteingang") { act(Doing.UNARCHIVE, rows) }
            state.role == FolderRole.SPAM -> BarAction(R.drawable.ic_inbox, "Kein Spam") { act(Doing.NOT_SPAM, rows) }
            state.role == FolderRole.DRAFTS -> null
            else -> BarAction(R.drawable.ic_archive, "Archivieren") { act(Doing.ARCHIVE, rows) }
        },
        BarAction(R.drawable.ic_snooze, "Später") { onSnooze(rows) }.takeIf { allowedSwipe(SwipeAction.SNOOZE, state.role, state.inArchive) != SwipeAction.NONE },
        BarAction(R.drawable.ic_move, "Verschieben") { onMove(rows) },
        if (selection.unread) BarAction(R.drawable.ic_mail_open, "Gelesen") { act(Doing.READ, rows) } else BarAction(R.drawable.ic_unread, "Ungelesen") { act(Doing.UNREAD, rows) },
        BarAction(R.drawable.ic_trash, "Löschen") { act(Doing.DELETE, rows) },
    )
}

private fun selectionMenu(state: ListState, act: (Doing) -> Unit) = listOfNotNull(
    MenuEntry(R.drawable.ic_star, "Markieren") { act(Doing.STAR) },
    MenuEntry(R.drawable.ic_star, "Markierung entfernen") { act(Doing.UNSTAR) },
    MenuEntry(R.drawable.ic_spam, "Als Spam melden") { act(Doing.SPAM) }.takeIf { state.role != FolderRole.SPAM && state.role != FolderRole.DRAFTS && state.role != FolderRole.SENT },
)

/** Drei Punkte der Mailliste. */
@Composable
private fun listMenu(app: HmeljApplication, state: ListState, onSelect: () -> Unit, onSync: () -> Unit): List<MenuEntry?> {
    val folder = state.folder
    val muted = mutedUntil(app, folder)
    return listOfNotNull(
        MenuEntry(R.drawable.ic_check, "Mails auswählen", onClick = onSelect).takeIf { !state.firstLoad },
        MenuEntry(R.drawable.ic_mail_open, "Alles als gelesen") { app.sorter.readAll(state.spec.folders.map { it.folderId }) },
        if (folder == null) null else if (muted != null) MenuEntry(R.drawable.ic_bell, "Wieder melden", "Stumm bis ${shortMoment(muted)}") { app.sorter.mute(folder, null) }
        else MenuEntry(R.drawable.ic_bell_off, "Ordner stummschalten") { app.sorter.show(SortSheet.Mute(folder)) },
        if (folder?.role == FolderRole.TRASH || folder?.role == FolderRole.SPAM) MenuEntry(R.drawable.ic_trash, "Leeren") { app.sorter.empty(folder) } else null,
        MenuEntry(R.drawable.ic_refresh, "Jetzt abgleichen", onClick = onSync),
    )
}

/** Was über der Liste steht, bis es erledigt ist. Höchstens eines davon. */
@Composable
private fun Notices(state: ListState, status: SyncStatus, onSignIn: () -> Unit, onOffline: () -> Unit, onBrowser: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val rejected = state.accounts.filter { it.id in status.rejected && (state.account == null || state.account.id == it.id) }
    val modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 10.dp)
    when {
        status.expired -> NoticeBlock(
            R.drawable.ic_key, "Bitte neu anmelden", "Neue Mails warten auf dem Server. Alles Gespeicherte bleibt hier.", modifier, urgent = true,
        ) { ActionButton("Anmelden", onSignIn) }
        status.unsupported -> NoticeBlock(
            R.drawable.ic_alert, "Der Server ist zu alt für diese App", "Bringe hmelj auf dem Server auf den neuesten Stand. Danach kommen die Mails von selbst.", modifier, urgent = true,
        )
        status.full -> NoticeBlock(R.drawable.ic_alert, "Laden angehalten", "Das Handy ist fast voll. Schon Gespeichertes bleibt.", modifier, urgent = true) {
            TextAction("Ansehen", onOffline)
        }
        rejected.isNotEmpty() -> NoticeBlock(
            R.drawable.ic_key, "Der Mailserver lehnt die Anmeldung ab",
            (if (rejected.size == 1) "„${rejected.single().name}“ bekommt" else "${rejected.joinToString(" und ") { "„${it.name}“" }} bekommen") +
                " gerade nichts Neues. Melde das Konto in den Einstellungen von hmelj im Browser neu an. Was du hier sortierst, wartet im Postausgang.",
            modifier, urgent = true,
        ) { TextAction("Im Browser öffnen", onBrowser) }
    }
}

/** Die einmalige Frage nach dem ersten Bezug, als Blatt über der Kontoleiste. */
@Composable
private fun DownloadQuestion(status: OfflineStatus, onLoad: () -> Unit, onLater: () -> Unit, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(
        modifier.fillMaxWidth().shadow(8.dp, SheetTop).background(colors.surfaceContainerLow, SheetTop).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("Alle Mails aufs Handy laden?", Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge, color = colors.onSurface)
        Text(
            (if (status.total == 1) "1 Mail" else "${number(status.total)} Mails") + ", etwa ${bytes(status.neededBytes)}. Frei sind ${bytes(status.freeBytes)}. Nur im WLAN" +
                if (status.missing > MANY) ", dauert mehrere Stunden." else ".",
            style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant,
        )
        Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ActionButton("Jetzt laden", onLoad, Modifier.weight(1f))
            ActionButton("Später", onLater, Modifier.weight(1f), filled = false)
        }
    }
}

/** Beim allerersten Start, solange noch keine Mail da ist. */
@Composable
private fun PlaceholderRow(index: Int) {
    val color = MaterialTheme.colorScheme.surfaceContainerHighest
    val shape = MaterialTheme.shapes.extraSmall
    Row(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.background).background(MaterialTheme.colorScheme.surfaceContainerLow, if (index == 0) SheetTop else RectangleShape)
            .heightIn(min = 80.dp).padding(start = 22.dp, top = if (index == 0) 18.dp else 10.dp, end = 16.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(44.dp).background(color, CircleShape))
        Column(Modifier.padding(top = 3.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.fillMaxWidth(.45f + index % 3 * .1f).height(12.dp).background(color, shape))
            Box(Modifier.fillMaxWidth(.9f - index % 2 * .15f).height(12.dp).background(color, shape))
            Box(Modifier.fillMaxWidth(.75f + index % 3 * .08f).height(12.dp).background(color, shape))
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
        if (state.unarchivedPossible) Chip("Nicht archiviert", ListFilter.UNARCHIVED in state.filters) { onFilter(ListFilter.UNARCHIVED) }
        if (state.account != null) Chip("Mit Unterordnern", state.withSubfolders, onSubfolders)
    }
}

@Composable
private fun DayHeading(heading: ListItem.Heading, behind: Color, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Box(if (heading.first) modifier.background(behind) else modifier) {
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
private fun ReturnedHeading(behind: Color) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.background(behind)) {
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
private fun EmptyList(state: ListState, onClearFilters: () -> Unit, next: SnoozedItem?, onSnoozed: () -> Unit, behind: Color) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.background(behind)) {
        Column(
            Modifier.fillMaxWidth().background(colors.surfaceContainerLow, SheetTop).padding(horizontal = 32.dp, vertical = 64.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            val done = state.inInbox && !state.filtered && !state.noAccounts
            // Die Dolde füllt im App-Symbol nur die Mitte, deshalb ist das Bild größer als sein Platz.
            if (done) Box(Modifier.size(104.dp), contentAlignment = Alignment.Center) { Image(painterResource(R.drawable.ic_launcher_foreground), null, Modifier.requiredSize(180.dp)) }
            else Icon(painterResource(if (state.filtered) R.drawable.ic_filter else if (state.noAccounts) R.drawable.ic_inbox else R.drawable.ic_folder), null, Modifier.size(40.dp), tint = colors.onSurfaceVariant)
            Text(
                when {
                    state.noAccounts -> "Auf dem Server ist noch kein Postfach"
                    state.filtered -> "Keine Mail passt zum Filter"
                    state.inInbox -> "Nichts mehr offen"
                    else -> "Dieser Ordner ist leer"
                },
                style = MaterialTheme.typography.titleLarge, color = colors.onSurface, textAlign = TextAlign.Center,
            )
            if (state.noAccounts) {
                Text(
                    "Richte es in hmelj im Browser ein. Danach erscheinen die Mails hier von selbst.",
                    style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant, textAlign = TextAlign.Center,
                )
            } else if (state.filtered) {
                TextAction("Filter ausschalten", onClearFilters)
            } else if (done && next != null) {
                Text(
                    "Als Nächstes kommt ${longMoment(next.wakeAt)} „${next.subject.ifBlank { "Kein Betreff" }}“ zurück.",
                    style = MaterialTheme.typography.bodyLarge.tabular(), color = colors.onSurfaceVariant, textAlign = TextAlign.Center,
                )
                TextAction("Zurückgestellte ansehen", onSnoozed)
            }
        }
    }
}

private fun stateLine(state: ListState, status: SyncStatus): String = when {
    status.offline -> {
        val stand = state.syncedAt?.let { ", ${standOf(it)}" }.orEmpty()
        "Offline$stand" + if (status.waiting > 0) " · ${status.waiting} im Postausgang" else ""
    }
    status.failed > 0 -> failedLine(status.failed)
    state.firstLoad && !status.expired && !status.unsupported -> "Erste Mails kommen gerade an"
    status.waiting > 0 -> "${status.waiting} im Postausgang"
    state.unread > 0 -> "${state.unread} ungelesen"
    state.syncedAt != null -> standOf(state.syncedAt)
    else -> "0 ungelesen"
}

/** „Stand 08:12“, an anderen Tagen „Stand 30.12., 08:12“. */
private fun standOf(millis: Long): String {
    val at = Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault())
    return "Stand ${(if (at.toLocalDate() == LocalDate.now()) STAND else STAND_DAY).format(at)}"
}

private val STAND = DateTimeFormatter.ofPattern("HH:mm")
private val STAND_DAY = DateTimeFormatter.ofPattern("dd.MM., HH:mm")
private const val PLACEHOLDERS = 8
private const val ROW_MS = 200

/** So lange nach einem Wischen rollt die Liste vielleicht noch nicht, obwohl sie gleich losläuft. */
private const val FLING_MS = 150L

/** So viele Texte schafft der Server in einer Stunde etwa. */
private const val MANY = 20_000

/** Ab vier zurückgekehrten Mails zeigt der Bereich drei, sonst verdrängt er die Liste. */
private const val RETURNED_FOLDED = 3

private val SheetTop = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)
