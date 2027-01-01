package com.hmelj.app.ui.list

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.paging.PagingData
import androidx.paging.cachedIn
import androidx.paging.filter
import androidx.paging.insertSeparators
import androidx.paging.map
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountSyncEntity
import com.hmelj.app.data.compose.StartedReply
import com.hmelj.app.data.compose.startedReplies
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ListFilter
import com.hmelj.app.data.db.ListFolder
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.SnoozedItem
import com.hmelj.app.data.mail.snoozedItems
import com.hmelj.app.data.net.ServerSettings
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

sealed interface ListItem {
    data class Mail(val row: MailRow) : ListItem
    data class Heading(val text: String, val first: Boolean) : ListItem
}

data class ListState(
    val accounts: List<AccountEntity>,
    /** Ordner des gewählten Kontos, in der Reihenfolge des Servers. */
    val folders: List<FolderEntity>,
    /** Null ist „Alle“. */
    val account: AccountEntity?,
    /** Null bei „Alle“, dann gilt [allRole]. */
    val folder: FolderEntity?,
    val allRole: String,
    val filters: Set<ListFilter>,
    val withSubfolders: Boolean,
    val filterOpen: Boolean,
    val unread: Int,
    /** Letzter Abgleich, null solange es keinen gab. */
    val syncedAt: Long?,
    val unreadByAccount: Map<String, Int>,
    val spec: MailListSpec,
    /** „Alle Eingänge“ und „Alle gesendeten“ gibt es nur ab zwei Konten und wenn der Server sie nicht abschaltet. */
    val showAll: Boolean,
    /** Tagesüberschriften, vom Server. */
    val groupByDay: Boolean,
    /** „Nicht archiviert“ gibt es nur in Gmails „Alle Nachrichten“. */
    val unarchivedPossible: Boolean,
    /** Der Server kennt für diesen Benutzer kein Konto. */
    val noAccounts: Boolean,
    /** Vom gezeigten Konto ist noch nicht alles da. */
    val firstLoad: Boolean,
    /** Der Archivordner oder einer darunter. */
    val inArchive: Boolean = false,
) {
    val role: String? get() = if (account == null) allRole else folder?.role
    val inInbox: Boolean get() = if (account == null) allRole == FolderRole.INBOX else folder?.role == FolderRole.INBOX
    val filtered: Boolean get() = filters.isNotEmpty() || withSubfolders
    /** Hier zählt, an wen eine Mail ging. */
    val showsRecipients: Boolean get() = role in setOf(FolderRole.SENT, FolderRole.DRAFTS)
    val title: String get() = folder?.name ?: if (accounts.isEmpty() || account != null) "Posteingang" else if (allRole == FolderRole.SENT) "Alle gesendeten" else "Alle Eingänge"
}

/** Die Mehrfachauswahl. */
data class Selection(
    val rows: Set<Long>,
    /** Mindestens eine davon ist ungelesen. */
    val unread: Boolean,
    /** Alle Zeilen dieser Ansicht, auch die nicht geladenen. Null, solange das noch gezählt wird. */
    val all: List<Long>?,
)

@OptIn(ExperimentalCoroutinesApi::class)
class MailListViewModel(
    private val app: HmeljApplication,
    db: HmeljDatabase,
    mails: MailRepository,
    private val saved: SavedStateHandle,
) : ViewModel() {

    private val filters: StateFlow<ArrayList<String>> = saved.getStateFlow(FILTERS, arrayListOf())
    private val choice = combine(
        combine(saved.getStateFlow<String?>(ACCOUNT, null), saved.getStateFlow<Long?>(FOLDER, null), saved.getStateFlow(ALL_ROLE, FolderRole.INBOX), ::Place),
        filters,
        saved.getStateFlow(SUBFOLDERS, false),
        saved.getStateFlow(FILTER_OPEN, false),
    ) { place, names, subfolders, open -> Choice(place, names.mapTo(LinkedHashSet(), ListFilter::valueOf), subfolders, open) }

    /** Null, bis die Datenbank zum ersten Mal geantwortet hat. */
    val state: StateFlow<ListState?> = combine(db.accounts().observeAll(), mails.folders(), db.accounts().observeSync(), choice, serverSettings(app), ::stateOf)
        .stateIn(viewModelScope, SharingStarted.Eagerly, null)

    val status: StateFlow<SyncStatus> = syncStatus(app).stateIn(viewModelScope, SharingStarted.Eagerly, SyncStatus())

    // Mehrfachauswahl. Die Zeilen mit dem, was über sie bekannt ist: gelesen oder nicht.
    private val picked: MutableStateFlow<Map<Long, Boolean>?> = MutableStateFlow(saved.get<LongArray>(PICKED)?.associateWith { false })
    private val allRows: Flow<List<Long>?> = combine(picked.map { it != null }.distinctUntilChanged(), state.filterNotNull().map { it.spec }.distinctUntilChanged(), ::Pair)
        .transformLatest { (active, spec) ->
            emit(null)
            if (active) emit(app.actions.rowsOf(spec))
        }

    /** Null, wenn nichts ausgewählt ist. */
    val selection: StateFlow<Selection?> = combine(picked, allRows) { rows, all -> rows?.let { Selection(it.keys, it.containsValue(false), all) } }
        .stateIn(viewModelScope, SharingStarted.Eagerly, null)

    /** „Mails auswählen“, noch ohne eine. */
    fun startSelection() = pick(emptyMap())

    /** Ist die letzte abgewählt, endet die Auswahl. */
    fun toggleRow(row: MailRow) {
        val rows = picked.value.orEmpty()
        pick((if (row.id in rows) rows - row.id else rows + (row.id to row.seen)).ifEmpty { null })
    }

    fun selectAll() {
        val all = selection.value?.all ?: return
        val unread = (state.value?.unread ?: 0) > 0
        pick(all.associateWith { picked.value?.get(it) ?: !unread })
    }

    fun endSelection() = pick(null)

    private fun pick(rows: Map<Long, Boolean>?) {
        picked.value = rows
        // Mehr fasst der gesicherte Zustand nicht.
        saved[PICKED] = rows?.keys?.takeIf { it.size <= MOST_SAVED }?.toLongArray()
    }

    // Beides beginnt sofort zu sammeln, auch beim Start aus einer Benachrichtigung. Was es braucht, muss deshalb darüber stehen.
    init {
        viewModelScope.launch {
            app.push.requestedAccount.filterNotNull().collect {
                openAccount(it)
                app.push.accountShown(it)
            }
        }
        viewModelScope.launch {
            app.sorter.handled.collect { handled -> if (picked.value?.let { rows -> handled.rows.any { it in rows } } == true) endSelection() }
        }
    }

    private val busy = MutableStateFlow(false)
    val refreshing: StateFlow<Boolean> = busy

    /** „Jetzt abgleichen“, auch durch Ziehen. */
    fun refresh() {
        if (busy.value) return
        busy.value = true
        app.live.retry()
        viewModelScope.launch {
            // Der Kreis verschwindet spätestens nach ein paar Sekunden: Der Abgleich geht auch ohne ihn weiter.
            val sync = app.scope.launch { app.sync.syncAll() }
            withTimeoutOrNull(REFRESH_SHOWN_MS) { sync.join() }
            busy.value = false
        }
    }

    private val spec = state.filterNotNull().map { it.spec }.distinctUntilChanged()

    /** Entwürfe auf dem Handy, in der Entwurfsansicht über den Mails. */
    val localDrafts: StateFlow<List<DraftEntity>> = state.filterNotNull().map { it.account?.id to (it.role == FolderRole.DRAFTS) }.distinctUntilChanged()
        .flatMapLatest { (account, drafts) ->
            if (!drafts) return@flatMapLatest flowOf(emptyList())
            // Was zu keinem Konto mehr gehört, steht bei jedem. Sonst wäre es nirgends zu finden.
            combine(db.drafts().observeWritten(), db.accounts().observeAll()) { all, accounts -> all.filter { draft -> account == null || draft.accountId == account || accounts.none { it.id == draft.accountId } } }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    /** Mails mit einer angefangenen Antwort. */
    val started: StateFlow<Map<Long, StartedReply>> = startedReplies(db).stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyMap())

    /** Ihre Fassungen vom Server. Sie stünden sonst doppelt da, oder noch da, wenn sie gerade verschickt werden. */
    private val replaced = state.filterNotNull().map { it.role == FolderRole.DRAFTS }.distinctUntilChanged().flatMapLatest { drafts ->
        if (!drafts) flowOf(emptySet()) else db.drafts().observePlaces().mapLatest { places ->
            places.mapNotNullTo(HashSet<Long>()) { at -> at.serverUid?.let { db.mails().idAt(at.serverAccountId.orEmpty(), at.serverFolder.orEmpty(), it) } }
        }
    }.distinctUntilChanged()

    val items: Flow<PagingData<ListItem>> = combine(state.filterNotNull().map { it.spec to it.groupByDay }.distinctUntilChanged(), replaced) { (spec, byDay), hidden -> Triple(spec, byDay, hidden) }.flatMapLatest { (spec, byDay, hidden) ->
        mails.list(spec).map { page -> if (hidden.isEmpty()) page else page.filter { it.id !in hidden } }.map { page -> if (byDay) withHeadings(page) else page.map<MailRow, ListItem> { ListItem.Mail(it) } }
    }.cachedIn(viewModelScope)

    val returned: StateFlow<List<MailRow>> = spec.flatMapLatest(mails::returned)
        .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    /** Was als Nächstes zurückkommt, für den leeren Posteingang. */
    val nextReturn: StateFlow<SnoozedItem?> = combine(snoozedItems(db), state.filterNotNull().map { it.account?.id }.distinctUntilChanged()) { items, account ->
        items.firstOrNull { account == null || it.accountId == account }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    /** Null ist „Alle“, dann mit der Rolle der Ordner, die zusammenkommen. */
    fun openAccount(id: String?, role: String = FolderRole.INBOX) {
        saved[ACCOUNT] = id ?: ALL
        saved[FOLDER] = null
        saved[ALL_ROLE] = role
        saved[SUBFOLDERS] = false
        endSelection()
    }

    fun openFolder(folder: FolderEntity) {
        saved[ACCOUNT] = folder.accountId
        saved[FOLDER] = folder.id
        saved[SUBFOLDERS] = false
        endSelection()
    }

    fun toggleFilter(value: ListFilter) {
        val now = filters.value
        saved[FILTERS] = ArrayList(if (value.name in now) now - value.name else now + value.name)
    }

    fun toggleSubfolders() {
        saved[SUBFOLDERS] = !(saved.get<Boolean>(SUBFOLDERS) ?: false)
    }

    fun toggleFilterBar() {
        saved[FILTER_OPEN] = !(saved.get<Boolean>(FILTER_OPEN) ?: false)
    }

    fun clearFilters() {
        saved[FILTERS] = arrayListOf<String>()
        saved[SUBFOLDERS] = false
    }

    private data class Place(val account: String?, val folder: Long?, val allRole: String)

    private data class Choice(val place: Place, val filters: Set<ListFilter>, val withSubfolders: Boolean, val filterOpen: Boolean)

    private fun stateOf(accounts: List<AccountEntity>, folders: List<FolderEntity>, syncs: List<AccountSyncEntity>, choice: Choice, settings: ServerSettings?): ListState {
        val place = choice.place
        val inboxes = folders.filter { it.role == FolderRole.INBOX }
        // Ohne Auswahl immer das erste Konto. Ebenso, wenn das gewählte nicht mehr da ist.
        val showAll = settings?.unifiedInbox != false && accounts.size > 1
        val account = if (place.account == ALL && showAll) null else accounts.firstOrNull { it.id == place.account } ?: accounts.firstOrNull()
        val own = if (account == null) emptyList() else folders.filter { it.accountId == account.id && !it.system }
        val folder = account?.let { own.firstOrNull { it.id == place.folder } ?: inboxes.firstOrNull { it.accountId == account.id } }
        val shown = when {
            account == null -> folders.filter { it.role == place.allRole }
            folder == null -> emptyList()
            choice.withSubfolders -> withDescendants(folder, own)
            else -> listOf(folder)
        }
        val archive = own.firstOrNull { it.role == FolderRole.ARCHIVE }
        val unarchivedPossible = folder?.archiveKnown == true && archive != null
        val filters = if (unarchivedPossible) choice.filters else choice.filters - ListFilter.UNARCHIVED
        // Eine Zeile je Konto gibt es ab dem ersten Bezug, den Stand erst an seinem Ende.
        val synced = syncs.filter { it.cursor != null }.mapTo(HashSet()) { it.accountId }
        return ListState(
            accounts = accounts,
            folders = own,
            account = account,
            folder = folder,
            allRole = place.allRole,
            filters = filters,
            withSubfolders = choice.withSubfolders,
            filterOpen = choice.filterOpen,
            unread = shown.sumOf { it.unread },
            // Der älteste Stand zählt: Alles Gezeigte ist mindestens so neu.
            syncedAt = syncs.filter { account == null || it.accountId == account.id }.mapNotNull { it.syncedAt }.minOrNull(),
            unreadByAccount = inboxes.associate { it.accountId to it.unread },
            spec = MailListSpec(
                shown.map { ListFolder(it.accountId, it.id) }, filters,
                archive = if (ListFilter.UNARCHIVED in filters && archive != null) withDescendants(archive, own).map { it.id } else emptyList(),
                threaded = settings?.conversationView == true,
            ),
            groupByDay = settings?.listGroupByDay != false,
            showAll = showAll,
            unarchivedPossible = unarchivedPossible,
            noAccounts = accounts.isEmpty() && settings != null,
            firstLoad = if (accounts.isEmpty()) settings == null else if (account == null) accounts.any { it.id !in synced } else account.id !in synced,
            inArchive = archive != null && folder != null && folder.id in MailActions.below(archive, own),
        )
    }

    private fun withDescendants(folder: FolderEntity, all: List<FolderEntity>): List<FolderEntity> {
        val children = all.groupBy { it.parentPath }
        fun collect(parent: FolderEntity): List<FolderEntity> = listOf(parent) + children[parent.path].orEmpty().flatMap(::collect)
        return collect(folder)
    }

    private fun withHeadings(page: PagingData<MailRow>): PagingData<ListItem> {
        val dates = MailDates(LocalDate.now(), ZoneId.systemDefault())
        return page.map { ListItem.Mail(it) }.insertSeparators { above, below ->
            val next = below?.let { dates.heading(it.row.date) } ?: return@insertSeparators null
            if (above == null) ListItem.Heading(next, first = true)
            else ListItem.Heading(next, first = false).takeIf { dates.heading(above.row.date) != next }
        }
    }

    companion object {
        private const val ACCOUNT = "account"
        private const val FOLDER = "folder"
        private const val FILTERS = "filters"
        private const val ALL_ROLE = "allRole"
        private const val SUBFOLDERS = "subfolders"
        private const val FILTER_OPEN = "filterOpen"
        private const val PICKED = "picked"
        private const val MOST_SAVED = 2_000
        private const val ALL = "*"
        private const val REFRESH_SHOWN_MS = 10_000L

        val Factory = viewModelFactory {
            initializer {
                val app = this[APPLICATION_KEY] as HmeljApplication
                MailListViewModel(app, app.database, app.mails, createSavedStateHandle())
            }
        }
    }
}
