package com.hmelj.app.data.search

import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.sync.ComposeDocuments
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

/** Eine gemerkte Suche, wie sie auch am Desktop steht. */
@Serializable
data class SavedSearch(
    val id: String,
    val name: String,
    val query: String,
    /** Null: in allen Konten. */
    val accountId: String? = null,
    /** Pfad des Ordners. Gilt nur, solange der Text keinen nennt. */
    val folder: String? = null,
    val unreadOnly: Boolean = false,
    val flaggedOnly: Boolean = false,
) {
    /**
     * Der Suchtext, mit dem die App dasselbe findet wie der Desktop. Dort meint eine gemerkte
     * Suche ohne Ordner den Posteingang, im Suchfeld der App dagegen alle Ordner.
     */
    val wording: String get() = buildList {
        add(query)
        if (flaggedOnly && SearchText.values(query, "is").none { it == "starred" }) add("is:starred")
        if (!SearchText.namesFolder(query) && (folder == null || accountId == null)) add("in:inbox")
    }.joinToString(" ")

    companion object {
        /** Das Gegenstück zu [wording]: Was gerade gesucht wird, so aufgeschrieben, dass der Desktop dasselbe findet. */
        fun of(wish: SearchWish, name: String, folder: String?): SavedSearch {
            val text = SearchText.finished(wish.text).trim()
            val query = buildList {
                if (text.isNotEmpty()) add(text)
                if (wish.withAttachment && SearchText.values(text, "has").isEmpty()) add("has:attachment")
                if (folder == null && !SearchText.namesFolder(text)) add("in:all")
            }.joinToString(" ")
            return SavedSearch(UUID.randomUUID().toString(), name.trim().take(LONGEST_NAME), query, wish.accountId, folder, wish.unread)
        }

        const val LONGEST_NAME = 80
        const val LONGEST_QUERY = 500
    }
}

/**
 * Die Liste der gemerkten Suchen. Lesen geht auch ohne Netz. Ändern nicht: Der Server kennt nur
 * die ganze Liste, und eine alte überschriebe, was am Desktop dazukam.
 */
class SavedSearches(private val db: HmeljDatabase, private val client: () -> ServerClient?, private val now: () -> Long = System::currentTimeMillis) {
    val all: Flow<List<SavedSearch>> = db.accounts().observeDocument(KEY).map { json -> json?.let { ServerJson.decodeFromString(ListSerializer(SavedSearch.serializer()), it) }.orEmpty() }

    suspend fun refresh() = ComposeDocuments(db, client, now).refresh(listOf(KEY), REFRESH_MS)

    suspend fun add(search: SavedSearch) = change { list ->
        val entry = ServerJson.encodeToJsonElement(SavedSearch.serializer(), search) as JsonObject
        if (list.size >= MOST) null else list + entry
    }

    suspend fun rename(id: String, name: String) = change { list -> list.map { if (it.id == id) JsonObject(it + ("name" to JsonPrimitive(name.trim().take(SavedSearch.LONGEST_NAME)))) else it } }

    suspend fun remove(id: String) = change { list -> list.filter { it.id != id } }

    enum class Outcome { DONE, NEEDS_CONNECTION, FULL, REFUSED }

    /** Holt die Liste frisch, ändert sie und schickt sie zurück. Was die App an einem Eintrag nicht kennt, bleibt daran stehen. */
    private suspend fun change(edit: (List<JsonObject>) -> List<JsonObject>?): Outcome {
        val client = client() ?: return Outcome.NEEDS_CONNECTION
        val path = "api/$KEY"
        val current = when (val result = client.get(path, JsonArray.serializer())) {
            is ServerResult.Success -> result.value.filterIsInstance<JsonObject>()
            is ServerResult.Rejected -> return Outcome.REFUSED
            is ServerResult.Failure -> return Outcome.NEEDS_CONNECTION
        }
        val new = edit(current) ?: return Outcome.FULL
        return when (val result = client.put(path, JsonArray(new), JsonArray.serializer(), JsonArray.serializer())) {
            is ServerResult.Success -> {
                db.accounts().putDocument(ServerDocumentEntity(KEY, result.value.toString(), now()))
                Outcome.DONE
            }
            is ServerResult.Rejected -> Outcome.REFUSED
            is ServerResult.Failure -> Outcome.NEEDS_CONNECTION
        }
    }

    private val JsonObject.id: String? get() = this["id"]?.jsonPrimitive?.contentOrNull

    companion object {
        const val KEY = "saved-searches"
        private const val MOST = 100
        private const val REFRESH_MS = 60_000L
    }
}
