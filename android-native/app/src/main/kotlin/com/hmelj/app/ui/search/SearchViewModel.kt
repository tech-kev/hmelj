package com.hmelj.app.ui.search

import android.util.LruCache
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.runtime.snapshotFlow
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import androidx.navigation.toRoute
import androidx.paging.PagingData
import androidx.paging.cachedIn
import androidx.sqlite.SQLiteException
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.compose.Suggestion
import com.hmelj.app.data.compose.Suggestions
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.SearchMarks
import com.hmelj.app.data.search.Period
import com.hmelj.app.data.search.SavedSearch
import com.hmelj.app.data.search.SavedSearches
import com.hmelj.app.data.search.SearchPlan
import com.hmelj.app.data.search.SearchPlanner
import com.hmelj.app.data.search.SearchText
import com.hmelj.app.data.search.SearchWish
import com.hmelj.app.data.search.ServerFindings
import com.hmelj.app.ui.SearchRoute
import com.hmelj.app.ui.list.RowHit
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import java.time.LocalDate
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** Wo und wonach außer den Wörtern gesucht wird. */
data class SearchScope(
    val accounts: List<AccountEntity> = emptyList(),
    /** Null: in allen Konten. */
    val account: AccountEntity? = null,
    /** Ordner des gewählten Kontos. */
    val folders: List<FolderEntity> = emptyList(),
    val folder: FolderEntity? = null,
    val unread: Boolean = false,
    val withAttachment: Boolean = false,
    /** Ordner aller Konten, für `in:`. */
    val everyFolder: List<FolderEntity> = emptyList(),
) {
    fun wish(text: String) = SearchWish(text, account?.id, folder?.id, unread, withAttachment)
}

/** Zahl der Treffer zu [plan]. */
data class SearchCount(val plan: SearchPlan, val hits: Int, /** Die Datenbank hat die Suche nicht beantwortet. */ val failed: Boolean = false)

/** Eine gemerkte Suche mit der Zahl ihrer ungelesenen Treffer, null solange gezählt wird. */
data class SavedEntry(val search: SavedSearch, val unread: Int?)

@OptIn(ExperimentalCoroutinesApi::class, FlowPreview::class)
class SearchViewModel(private val app: HmeljApplication, private val saved: SavedStateHandle) : ViewModel() {
    init {
        if (!saved.contains(ACCOUNT)) saved[ACCOUNT] = saved.toRoute<SearchRoute>().accountId
        viewModelScope.launch { withDatabaseErrors({ }) { app.savedSearches.refresh() } }
    }

    /** Das Feld hält seinen Text selbst. Bekommt es ihn von außen zurück, gehen bei schnellem Tippen Zeichen verloren. */
    val input = TextFieldState(saved[TEXT] ?: "")
    val typed: String get() = input.text.toString()
    private val text: StateFlow<String> = snapshotFlow { typed }.onEach { saved[TEXT] = it }.stateIn(viewModelScope, SharingStarted.Eagerly, typed)
    val recent: StateFlow<List<String>> = app.prefs.recentSearches

    val scope: StateFlow<SearchScope> = combine(
        combine(app.database.accounts().observeAll(), app.database.folders().observeAll(), ::Pair),
        saved.getStateFlow<String?>(ACCOUNT, null), saved.getStateFlow<Long?>(FOLDER, null), saved.getStateFlow(UNREAD, false), saved.getStateFlow(ATTACHMENT, false),
    ) { (accounts, folders), accountId, folderId, unread, attachment ->
        val account = accounts.firstOrNull { it.id == accountId }
        val own = if (account == null) emptyList() else folders.filter { it.accountId == account.id && !it.system }
        SearchScope(accounts, account, own, own.firstOrNull { it.id == folderId }, unread, attachment, folders)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, SearchScope())

    /** Null, solange nichts zu suchen ist. */
    private val plan: StateFlow<SearchPlan?> = combine(text.debounce { if (it.isEmpty()) 0 else TYPING_MS }, scope) { text, scope -> SearchPlanner.plan(scope.wish(text), scope.accounts, scope.everyFolder) }
        .distinctUntilChanged().flowOn(Dispatchers.Default).stateIn(viewModelScope, SharingStarted.Eagerly, null)

    val hits: Flow<PagingData<MailRow>> = plan.flatMapLatest { if (it == null) flowOf(PagingData.empty()) else app.mails.search(it.spec) }.cachedIn(viewModelScope)

    /** Null, solange gezählt wird oder nichts zu suchen ist. */
    val count: StateFlow<SearchCount?> = plan.flatMapLatest { plan ->
        if (plan == null) flowOf(null)
        else if (plan.tooLong) flowOf(SearchCount(plan, 0))
        else app.mails.countOf(listOf(plan.spec), MOST_COUNTED + 1).map { SearchCount(plan, it.single()) }.orWhenFailing(SearchCount(plan, 0, failed = true))
    }.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    /** Wie viele Texte die Suche noch nicht kennt. */
    val missing: StateFlow<Int> = text.map { it.isNotEmpty() }.distinctUntilChanged()
        .flatMapLatest { searching -> if (searching) app.offline.observe().map { it.missing } else flowOf(0) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), 0)

    /** Ein Fehler der Datenbank beendet nicht die App. Nach einer Pause kommt der nächste Versuch. */
    private fun <T> Flow<T>.orWhenFailing(shown: T): Flow<T> = retryWhen { error, _ ->
        if (error !is SQLiteException) return@retryWhen false
        emit(shown)
        delay(AGAIN_MS)
        true
    }

    /** Ein Zeichen mehr als erlaubt: So zeigt sich, dass es zu viel war, und niemand trägt ein ganzes Buch mit sich herum. */
    val enteringText = InputTransformation { if (length > SearchPlanner.LONGEST + 1) replace(SearchPlanner.LONGEST + 1, length, "") }

    fun type(value: String) = input.setTextAndPlaceCursorAtEnd(value.take(SearchPlanner.LONGEST + 1))

    fun chooseAccount(id: String?) {
        saved[ACCOUNT] = id
        saved[FOLDER] = null
    }

    /** Ein Ordner aus der Liste und einer im Text widersprächen sich. Es gilt der zuletzt gewählte. */
    fun chooseFolder(id: Long?) {
        nameFolder(null)
        saved[FOLDER] = id
    }

    /** Ordner, die in jedem Konto anders heißen: „in:sent“, „in:anywhere“. */
    fun nameFolder(word: String?) {
        saved[FOLDER] = null
        if (word != null || SearchText.values(typed, "in").isNotEmpty()) type(SearchText.replace(typed, setOf("in"), listOfNotNull(word?.let { "in:$it" })))
    }

    fun toggleUnread() {
        saved[UNREAD] = !scope.value.unread
    }

    fun toggleAttachment() {
        saved[ATTACHMENT] = !scope.value.withAttachment
    }

    fun searchEverywhere() {
        chooseAccount(null)
        saved[UNREAD] = false
        saved[ATTACHMENT] = false
    }

    fun chooseFrom(who: String?) = type(SearchText.withFrom(typed, who))

    fun choosePeriod(period: Period?) = type(SearchText.withPeriod(typed, period))

    fun chooseDays(first: LocalDate, last: LocalDate) = type(SearchText.withDays(typed, first, last))

    suspend fun people(typed: String): List<Suggestion> = Suggestions.of(typed, emptyList(), emptyList(), app.drafts.contacts(), emptyList()).take(MOST_PEOPLE)

    /** Die Suche hat etwas gebracht: Sie steht beim nächsten Mal unter „Zuletzt gesucht“. */
    fun remember() {
        if (plan.value?.tooLong != true) app.prefs.addSearch(SearchText.finished(typed))
    }

    // Auf dem Server

    private val findings = MutableStateFlow<ServerFindings?>(null)
    private var searching: Job? = null

    /** Was der Server zu genau dieser Suche weiß. Null, solange niemand ihn gefragt hat. */
    val server: StateFlow<ServerFindings?> = findings

    /** Nur was die Suche auf dem Handy nicht schon zeigt. */
    val serverHits: StateFlow<List<MailRow>> = combine(findings.map { it?.mails.orEmpty() }.distinctUntilChanged(), plan, ::Pair)
        .flatMapLatest { (mails, plan) -> if (plan == null || mails.isEmpty()) flowOf(emptyList()) else app.mails.besides(plan.spec, mails).orWhenFailing(emptyList()) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    fun searchOnServer() {
        val scope = scope.value
        val wish = scope.wish(typed)
        if (app.link.offlineSince.value != null) return app.messages.say(NEEDS_CONNECTION)
        remember()
        searching?.cancel()
        findings.value = ServerFindings()
        searching = viewModelScope.launch(Dispatchers.Default) {
            withDatabaseErrors({ findings.value = ServerFindings(state = ServerFindings.State.FAILED) }) { app.serverSearch.run(wish, scope.folder?.path).collect { findings.value = it } }
        }
    }

    fun stopServer() {
        searching?.cancel()
        findings.value = null
    }

    init {
        viewModelScope.launch {
            var before = plan.value
            plan.collect {
                // Andere Frage: Die alte Antwort gilt nicht mehr, und der Server soll aufhören.
                if (it != before) stopServer()
                before = it
            }
        }
    }

    // Gemerkte Suchen

    val savedSearches: StateFlow<List<SavedEntry>> = combine(app.savedSearches.all.distinctUntilChanged(), scope.map { it.accounts to it.everyFolder }.distinctUntilChanged(), ::Pair)
        .flatMapLatest { (all, known) ->
            val (accounts, folders) = known
            if (all.isEmpty()) return@flatMapLatest flowOf(emptyList())
            val plans = all.map { search ->
                // Das Konto gibt es nicht mehr, oder nicht auf diesem Handy.
                if (search.accountId != null && accounts.none { it.id == search.accountId }) return@map null
                SearchPlanner.plan(SearchWish(wordingOf(search, folders), search.accountId, folderOf(search, folders)?.id, unread = true), accounts, folders)?.takeIf { !it.tooLong }
            }
            flow {
                emit(all.map { SavedEntry(it, null) })
                app.mails.countOf(plans.filterNotNull().map { it.spec }, MOST_COUNTED + 1).collect { counts ->
                    val next = counts.iterator()
                    emit(all.zip(plans) { search, plan -> SavedEntry(search, if (plan == null) null else next.next()) })
                }
            }.orWhenFailing(all.map { SavedEntry(it, null) })
        }.flowOn(Dispatchers.Default).stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), emptyList())

    private fun folderOf(search: SavedSearch, folders: List<FolderEntity>): FolderEntity? =
        if (search.accountId == null || SearchText.namesFolder(search.query)) null else folders.firstOrNull { it.accountId == search.accountId && it.path == search.folder }

    /** Den Ordner gibt es nicht mehr: Dann steht sein Name im Text, und die App sagt, dass sie ihn nicht kennt. */
    private fun wordingOf(search: SavedSearch, folders: List<FolderEntity>): String {
        val lost = search.accountId != null && search.folder != null && !SearchText.namesFolder(search.query) && folderOf(search, folders) == null
        return if (lost) "${search.wording} in:\"${search.folder}\"" else search.wording
    }

    fun open(search: SavedSearch) {
        val known = scope.value
        if (search.accountId != null && known.accounts.none { it.id == search.accountId }) return app.messages.say("Das Konto zu dieser Suche gibt es nicht mehr")
        saved[ACCOUNT] = search.accountId
        saved[FOLDER] = folderOf(search, known.everyFolder)?.id
        saved[UNREAD] = search.unreadOnly
        saved[ATTACHMENT] = false
        type(wordingOf(search, known.everyFolder))
    }

    /** So stünde die Suche auf der Liste. */
    fun toKeep(name: String): SavedSearch = SavedSearch.of(scope.value.wish(typed), name, scope.value.folder?.path)

    fun keep(name: String) = change("Gemerkt") { add(toKeep(name)) }

    fun rename(search: SavedSearch, name: String) = change("Umbenannt") { rename(search.id, name) }

    fun forget(search: SavedSearch) = change("Entfernt") { remove(search.id) }

    private fun change(done: String, act: suspend SavedSearches.() -> SavedSearches.Outcome) {
        app.scope.launch {
            val outcome = withDatabaseErrors({ SavedSearches.Outcome.REFUSED }) { app.savedSearches.act() }
            app.messages.say(
                when (outcome) {
                    SavedSearches.Outcome.DONE -> done
                    SavedSearches.Outcome.NEEDS_CONNECTION -> NEEDS_CONNECTION
                    SavedSearches.Outcome.FULL -> "Mehr als 100 Suchen lassen sich nicht merken"
                    SavedSearches.Outcome.REFUSED -> "Das hat nicht geklappt"
                },
            )
        }
    }

    // Beim Tippen fragt jede sichtbare Zeile nach jedem Buchstaben neu.
    private val texts = object : LruCache<Long, String>(MOST_TEXT) {
        override fun sizeOf(key: Long, value: String) = value.length + 1
    }
    private val folders = LruCache<Long, String>(500)

    suspend fun hit(row: MailRow, words: List<String>): RowHit {
        val marks = SearchMarks(words)
        val folder = folders[row.id] ?: app.mails.folderNameOf(row.id)?.also { folders.put(row.id, it) }
        // Steht das Wort schon in der Vorschau, sagt die Fundstelle nichts Neues.
        if (marks.find(row.preview, inside = false).isNotEmpty()) return RowHit(marks, null, folder)
        val body = texts[row.id] ?: app.mails.plainText(row.id)?.take(LONGEST_TEXT)?.also { texts.put(row.id, it) }
        return RowHit(marks, body?.let(marks::snippet), folder)
    }

    companion object {
        const val MOST_COUNTED = 999
        private const val MOST_PEOPLE = 6
        private const val TYPING_MS = 150L
        private const val AGAIN_MS = 5_000L
        private const val MOST_TEXT = 2_000_000
        private const val LONGEST_TEXT = 200_000
        private const val TEXT = "text"
        private const val ACCOUNT = "account"
        private const val FOLDER = "folder"
        private const val UNREAD = "unread"
        private const val ATTACHMENT = "attachment"

        /** Ab zwei Zeichen, vorher träfe fast alles. */
        fun canSearch(text: String): Boolean = SearchPlanner.plan(SearchWish(text), emptyList(), emptyList()) != null

        val Factory = viewModelFactory { initializer { SearchViewModel(this[APPLICATION_KEY] as HmeljApplication, createSavedStateHandle()) } }
    }
}
