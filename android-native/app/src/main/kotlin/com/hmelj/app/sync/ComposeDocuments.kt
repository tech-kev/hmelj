package com.hmelj.app.sync

import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.search.SavedSearches
import kotlinx.serialization.json.JsonElement

/** Vorlagen, Gruppen, Geplantes, Nachfassen und angefangene Antworten: Listen, die der Server als Ganzes liefert. */
class ComposeDocuments(private val db: HmeljDatabase, private val client: () -> ServerClient?, private val now: () -> Long = System::currentTimeMillis) {
    /** Holt, was älter ist als [maxAge]. Fehlt das Netz, gilt der alte Stand. Wahr, wenn danach alles frisch ist. */
    suspend fun refresh(keys: List<String> = ALL, maxAge: Long = 0): Boolean {
        var fresh = true
        for (key in keys) {
            val old = db.accounts().document(key)
            if (old != null && now() - old.fetchedAt in 0..<maxAge) continue
            val result = client()?.get("api/$key", JsonElement.serializer())
            if (result is ServerResult.Success) db.accounts().putDocument(ServerDocumentEntity(key, result.value.toString(), now())) else fresh = false
            if (result == ServerResult.Offline || result == ServerResult.SignedOut) return false
        }
        return fresh
    }

    companion object {
        val ALL = listOf(Drafts.DRAFT_STATE, Drafts.SCHEDULED, Drafts.FOLLOW_UPS, Drafts.TEMPLATES, Drafts.GROUPS, SavedSearches.KEY)

        /** Was sich durch Senden und Speichern ändert. */
        val MOVING = listOf(Drafts.DRAFT_STATE, Drafts.SCHEDULED, Drafts.FOLLOW_UPS)
        const val AGE_MS = 300_000L
    }
}
