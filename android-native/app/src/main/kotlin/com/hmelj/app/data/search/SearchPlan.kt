package com.hmelj.app.data.search

import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.net.ServerJson
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

/** Was im Suchfeld steht und daneben gewählt ist. */
data class SearchWish(
    val text: String,
    /** Null: in allen Konten. */
    val accountId: String? = null,
    val folderId: Long? = null,
    val unread: Boolean = false,
    val withAttachment: Boolean = false,
)

/** Eine Suche, fertig für die Datenbank. */
data class SearchPlan(
    val spec: SearchSpec,
    /** Was in den Treffern hervorgehoben wird. */
    val marks: List<String>,
    /** Namen aus `in:`, zu denen es in keinem der Konten einen Ordner gibt. */
    val unknown: List<String>,
    /** Papierkorb und Spam sind nicht dabei, weil niemand sie genannt hat. */
    val sparesBins: Boolean,
    /** Mehr, als die Datenbank auf einmal prüfen kann. Gesucht wird dann gar nicht. */
    val tooLong: Boolean = false,
)

object SearchPlanner {
    /** So viele Zeichen und Begriffe darf eine Suche haben. SQLite gibt bei rund 1.000 Begriffen auf. */
    const val LONGEST = 1_000
    const val MOST_TERMS = 50

    /** Null, solange zu wenig dasteht: Ein einzelnes Zeichen träfe fast alles. */
    fun plan(wish: SearchWish, accounts: List<AccountEntity>, folders: List<FolderEntity>): SearchPlan? {
        if (wish.text.length > LONGEST || SearchSyntax.tokens(wish.text).size > MOST_TERMS) return SearchPlan(SearchSpec(emptyList()), emptyList(), emptyList(), sparesBins = false, tooLong = true)
        val (named, rest) = SearchSyntax.splitFolders(SearchText.finished(wish.text))
        val words = SearchSyntax.parse(rest)
        val all = words.required + words.excluded
        val letters = all.filter { it.field == null }.sumOf { term -> term.text.count(Char::isLetterOrDigit).coerceAtLeast(if (term.text.length > 1) 2 else 0) }
        if (named.isEmpty() && letters < 2 && all.none { it.field != null }) return null
        val asked = if (wish.accountId == null) accounts else accounts.filter { it.id == wish.accountId }
        val own = folders.groupBy { it.accountId }
        val found = LinkedHashSet<Long>()
        val missing = HashMap<String, Int>()
        val chosen = wish.folderId?.takeIf { named.isEmpty() }
        if (chosen != null) found += chosen
        else for (account in asked) {
            val result = SearchSyntax.resolveFolders(named, own[account.id].orEmpty(), boxesOf(account))
            result.found.mapTo(found) { it.id }
            result.unknown.distinct().forEach { missing.merge(it, 1, Int::plus) }
        }
        // Vor dem ersten Abgleich kennt die App noch keine Ordner. Dann schränkt auch keiner ein.
        val limited = named.isNotEmpty() || chosen != null || asked.any { !own[it.id].isNullOrEmpty() }
        return SearchPlan(
            SearchSpec(words.required, wish.accountId, if (found.isEmpty() && limited) listOf(SearchSpec.NOWHERE) else found.toList(), wish.unread, wish.withAttachment, words.excluded),
            words.required.filter { it.field in MARKED }.map { it.text }.distinct(),
            // Ein Ordner, den es nur in einem der Konten gibt, ist eine gute Frage an alle.
            if (asked.isEmpty()) emptyList() else missing.filterValues { it == asked.size }.keys.toList(),
            sparesBins = named.isEmpty() && chosen == null,
        )
    }

    private fun boxesOf(account: AccountEntity): Map<String, String> = ServerJson.decodeFromString(MapSerializer(String.serializer(), String.serializer()), account.boxes)

    private val MARKED = setOf(null, "subject", "from", "to", "body")
}
