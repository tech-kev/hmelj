package com.hmelj.app.ui.search

import android.util.LruCache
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
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.SearchMarks
import com.hmelj.app.ui.SearchRoute
import com.hmelj.app.ui.list.RowHit
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.stateIn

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
) {
    val narrowed: Boolean get() = account != null || unread || withAttachment
}

/** Zahl der Treffer zu [words]. */
data class SearchCount(val words: List<String>, val hits: Int)

@OptIn(ExperimentalCoroutinesApi::class, FlowPreview::class)
class SearchViewModel(private val app: HmeljApplication, private val saved: SavedStateHandle) : ViewModel() {
    init {
        if (!saved.contains(ACCOUNT)) saved[ACCOUNT] = saved.toRoute<SearchRoute>().accountId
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
        SearchScope(accounts, account, own, own.firstOrNull { it.id == folderId }, unread, attachment)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, SearchScope())

    private val query = combine(text.map(::wordsOf).distinctUntilChanged().debounce { if (it.isEmpty()) 0 else TYPING_MS }, scope) { words, scope ->
        words to SearchSpec(SearchIndex.terms(words.joinToString(" ")), scope.account?.id, listOfNotNull(scope.folder?.id), scope.unread, scope.withAttachment)
    }.distinctUntilChanged()

    val hits: Flow<PagingData<MailRow>> = query.flatMapLatest { (_, spec) -> app.mails.search(spec) }.cachedIn(viewModelScope)

    /** Null, solange gezählt wird oder nichts zu suchen ist. */
    val count: StateFlow<SearchCount?> = query.mapLatest { (words, spec) -> if (words.isEmpty()) null else SearchCount(words, app.mails.searchCount(spec, MOST_COUNTED + 1)) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, null)

    /** Wie viele Texte die Suche noch nicht kennt. */
    val missing: StateFlow<Int> = text.map { it.isNotEmpty() }.distinctUntilChanged()
        .flatMapLatest { searching -> if (searching) app.offline.observe().map { it.missing } else flowOf(0) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), 0)

    fun type(value: String) = input.setTextAndPlaceCursorAtEnd(value)

    fun chooseAccount(id: String?) {
        saved[ACCOUNT] = id
        saved[FOLDER] = null
    }

    fun chooseFolder(id: Long?) {
        saved[FOLDER] = id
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

    /** Die Suche hat etwas gebracht: Sie steht beim nächsten Mal unter „Zuletzt gesucht“. */
    fun remember() = app.prefs.addSearch(typed)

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
        private const val TYPING_MS = 150L
        private const val MOST_TEXT = 2_000_000
        private const val LONGEST_TEXT = 200_000
        private const val TEXT = "text"
        private const val ACCOUNT = "account"
        private const val FOLDER = "folder"
        private const val UNREAD = "unread"
        private const val ATTACHMENT = "attachment"

        /** Ab zwei Zeichen, vorher träfe fast alles. */
        fun wordsOf(text: String): List<String> = SearchIndex.words(text).let { if (it.sumOf(String::length) < 2) emptyList() else it }

        val Factory = viewModelFactory { initializer { SearchViewModel(this[APPLICATION_KEY] as HmeljApplication, createSavedStateHandle()) } }
    }
}
