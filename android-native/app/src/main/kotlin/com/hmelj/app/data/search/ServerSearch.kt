package com.hmelj.app.data.search

import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.encodePath
import java.time.ZoneId
import kotlinx.coroutines.channels.trySendBlocking
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.transform
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Zwischenstand oder Ende einer Suche auf dem Server. */
data class ServerFindings(
    /** Gefundene Mails, die es auch auf dem Handy gibt. */
    val mails: List<Long> = emptyList(),
    /** Gefunden, steht aber auch nach einem Abgleich in keiner Liste auf dem Handy. */
    val unknown: Int = 0,
    val searched: Int = 0,
    val folders: Int = 0,
    val state: State = State.RUNNING,
    /** Ordner, die nicht geantwortet haben. */
    val silent: List<String> = emptyList(),
    /** Der Server hat mehr gefunden, als er auf einmal schickt, oder nicht alles durchsehen können. */
    val more: Boolean = false,
) {
    enum class State { RUNNING, DONE, OFFLINE, SIGNED_OUT, FAILED }
}

/** Sucht beim Mailserver, auch in Texten, die nicht auf dem Handy sind. Er sieht jeden Ordner einzeln durch, das dauert manchmal Minuten. */
class ServerSearch(private val db: HmeljDatabase, private val client: () -> ServerClient?, private val sync: suspend (accountId: String) -> Unit) {
    @Serializable
    private data class Answer(
        val messages: List<Hit> = emptyList(), val total: Int = 0, val progress: Progress? = null, val notAnswered: List<String> = emptyList(),
        val notSearched: List<String> = emptyList(), val notSearchedSize: List<String> = emptyList(), val incomplete: Boolean = false,
    )

    @Serializable
    private data class Hit(val uid: JsonPrimitive, val folder: String? = null, val account: Owner? = null)

    @Serializable
    private data class Owner(val id: String)

    @Serializable
    private data class Progress(val done: Int = 0, val of: Int = 0)

    private data class Spot(val accountId: String, val folder: String, val uid: String)

    /** Endet von selbst. Wer nicht mehr sammelt, bricht auch die Suche auf dem Server ab. */
    fun run(wish: SearchWish, folder: String?): Flow<ServerFindings> = channelFlow<Pair<ServerResult<JsonObject>, Boolean>> {
        val client = client() ?: return@channelFlow send(ServerResult.Offline to true)
        send(client.stream(path(wish, folder)) { part -> trySendBlocking(ServerResult.Success(part) to false) } to true)
    }.conflate().let { parts ->
        var shown = ServerFindings()
        parts.transform { (result, last) ->
            if (result !is ServerResult.Success) {
                val state = when (result) {
                    ServerResult.Offline -> ServerFindings.State.OFFLINE
                    ServerResult.SignedOut -> ServerFindings.State.SIGNED_OUT
                    else -> ServerFindings.State.FAILED
                }
                return@transform emit(shown.copy(state = state))
            }
            val answer = ServerJson.decodeFromJsonElement(Answer.serializer(), result.value)
            val spots = answer.messages.mapNotNull { hit -> Spot(hit.account?.id ?: wish.accountId ?: return@mapNotNull null, hit.folder ?: return@mapNotNull null, hit.uid.contentOrNull ?: return@mapNotNull null) }.distinct()
            var known = known(spots)
            shown = ServerFindings(known.values.distinct(), 0, answer.progress?.done ?: shown.folders, answer.progress?.of ?: shown.folders)
            if (!last) return@transform emit(shown)
            val missing = spots.filter { it !in known }
            if (missing.isNotEmpty()) {
                emit(shown)
                missing.map { it.accountId }.distinct().forEach { sync(it) }
                known = known(spots)
            }
            emit(
                shown.copy(
                    mails = known.values.distinct(), unknown = spots.count { it !in known }, state = ServerFindings.State.DONE,
                    silent = answer.notAnswered + (answer.notSearched + answer.notSearchedSize).distinct(), more = answer.incomplete || answer.total > answer.messages.size,
                ),
            )
        }
    }

    private suspend fun known(spots: List<Spot>): Map<Spot, Long> = buildMap { for (spot in spots) db.mails().idAt(spot.accountId, spot.folder, spot.uid)?.let { put(spot, it) } }

    companion object {
        private const val PAGE = 500
        private val ATTACHMENT_FIELDS = setOf("has", "filetype", "filename")

        fun path(wish: SearchWish, folder: String?, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): String {
            val query = query(wish, folder, now, zone)
            val view = if (wish.accountId == null) "api/unified/inbox?" else "api/messages/INBOX?account=${encodePath(wish.accountId)}&"
            return view + "q=${encodePath(query)}&stream=1&pageSize=$PAGE" + (if (onlyAttachments(query)) "" else "&scope=account") + if (wish.unread) "&unread=1" else ""
        }

        /** Derselbe Text, aber mit den Tagen dieses Handys und immer mit Ordnern: So sucht der Server dort, wo auch die App sucht. */
        fun query(wish: SearchWish, folder: String?, now: Long, zone: ZoneId): String {
            val text = SearchSyntax.rewrite(SearchText.finished(wish.text)) { token ->
                if (token.field !in SearchSyntax.DATE_FIELDS) return@rewrite null
                val window = SearchSyntax.dateWindow(SearchTerm(token.field, token.text), now, zone)
                token.sign + if (window.from != null) "after:@${window.from}" else "before:@${window.to}"
            }
            return buildList {
                if (text.isNotBlank()) add(text)
                if (wish.withAttachment) add("has:attachment")
                if (!SearchText.namesFolder(text)) add(if (folder == null) "in:all" else "in:\"$folder\"")
            }.joinToString(" ")
        }

        /** Nach Anhängen kann kein Mailserver suchen. Der Server läse dafür jede Mail einzeln, sein Verzeichnis weiß es sofort. */
        private fun onlyAttachments(query: String): Boolean {
            val words = SearchSyntax.parse(SearchSyntax.splitFolders(query).second)
            return words.required.all { it.field in ATTACHMENT_FIELDS } && (words.required + words.excluded).any { it.field in ATTACHMENT_FIELDS }
        }
    }
}
