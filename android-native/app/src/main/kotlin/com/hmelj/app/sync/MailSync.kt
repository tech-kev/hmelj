package com.hmelj.app.sync

import androidx.room.immediateTransaction
import androidx.room.useWriterConnection
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.net.ChangesPage
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.data.net.WireAccount
import com.hmelj.app.data.net.encodePath
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Der Abgleich über alle Konten: Kontenliste, Einstellungen und je Konto [AccountSync]. */
class MailSync(
    private val db: HmeljDatabase,
    private val client: () -> ServerClient?,
    private val gate: AccountGate = AccountGate(),
    /** Nach jedem Abgleich eines Kontos, und wenn eins weg ist. */
    private val onSynced: suspend () -> Unit = {},
    pageSize: Int = 500,
) {
    private val applier = ChangeApplier(db)
    private val engine = AccountSync(db, client, applier, gate, pageSize)
    private val reminders = Reminders(db, client, gate)

    /** Holt Konten und Einstellungen und danach die Änderungen aller Konten. Das Ergebnis ist das schlechteste davon. */
    suspend fun syncAll(): SyncOutcome = guarded {
        refresh() ?: coroutineScope {
            db.accounts().all().map { account -> async { syncOne(account.id) } }.awaitAll().maxOrNull() ?: SyncOutcome.DONE
        }
    }

    suspend fun syncAccount(accountId: String): SyncOutcome = guarded { syncOne(accountId) }

    private val outOfSpace = MutableStateFlow(false)

    /** Beim letzten Abgleich ließ sich nichts mehr speichern. */
    val storageFull: StateFlow<Boolean> = outOfSpace

    /** Ein Fehler beim Speichern oder eine Antwort, die keiner versteht, beendet den Abgleich, nicht die App. */
    private suspend fun guarded(block: suspend () -> SyncOutcome): SyncOutcome {
        val outcome = try {
            withDatabaseErrors({ full -> if (full) SyncOutcome.FULL else SyncOutcome.FAILED }, block)
        } catch (_: SerializationException) {
            SyncOutcome.FAILED
        }
        if (outcome == SyncOutcome.FULL) outOfSpace.value = true else if (outcome == SyncOutcome.DONE) outOfSpace.value = false
        return outcome
    }

    /** Nur „Wieder da“ und Zurückgestelltes, wenn der Aufrufer das Konto schon für sich hat. */
    suspend fun loadRemindersHeld(accountId: String) = reminders.loadHeld(accountId)

    private suspend fun syncOne(accountId: String): SyncOutcome {
        // Den Betreff nach geänderten Betreffregeln schickt der Server nicht von selbst neu.
        val rules = db.accounts().document(SUBJECT_RULES)?.json
        val applied = db.accounts().document(rulesOf(accountId))?.json
        val remember: suspend () -> Unit = { if (rules != null) db.accounts().putDocument(ServerDocumentEntity(rulesOf(accountId), rules, System.currentTimeMillis())) }
        if (rules != null && applied == null) remember()
        val outcome = engine.sync(accountId, whole = applied != null && rules != null && applied != rules, onBegun = remember)
        if (outcome == SyncOutcome.DONE) {
            reminders.load(accountId)
            onSynced()
        }
        if (outcome != SyncOutcome.GONE) return outcome
        // Erst wenn es auch in der Liste fehlt, ist es wirklich weg.
        val listed = when (val result = accounts()) {
            is ServerResult.Success -> result.value
            is ServerResult.Failure -> return outcomeOf(result)
        }
        if (listed.any { it.id == accountId }) return SyncOutcome.FAILED
        applier.deleteAccount(accountId)
        onSynced()
        return SyncOutcome.DONE
    }

    /** Was nicht im Änderungsprotokoll steht: Konten, Einstellungen und persönlich ausgeblendete Ordner. */
    private suspend fun refresh(): SyncOutcome? {
        val listed = when (val result = accounts()) {
            is ServerResult.Success -> result.value
            is ServerResult.Failure -> return outcomeOf(result)
        }
        val settings = when (val result = client()?.get("api/settings", JsonObject.serializer())) {
            null -> return SyncOutcome.SIGNED_OUT
            is ServerResult.Success -> result.value
            is ServerResult.Failure -> return outcomeOf(result)
        }
        storeMutes(listed.associate { it.id to it.folderMutes })
        val order = ServerJson.decodeFromJsonElement(ServerSettings.serializer(), settings).accountOrder
        // Abgeschaltete gleicht niemand ab. Ob es sie noch gibt, klärt sich deshalb hier.
        val names = listed.mapTo(HashSet()) { it.id }
        db.accounts().everyone().filter { it.disabled && it.id !in names }.forEach { syncOne(it.id) }
        store(listed.sortedBy { account -> order.indexOf(account.id).let { if (it < 0) order.size else it } })
        // Erst danach: Einstellungen ohne Konten heißt, dass der Server keine hat.
        db.accounts().putDocument(ServerDocumentEntity(SETTINGS, settings.toString(), System.currentTimeMillis()))
        refreshPeople()
        return coroutineScope { db.accounts().all().map { async { refreshFolders(it.id) } }.awaitAll().firstOrNull { it != null } }
    }

    /** Kontakte, vertraute Absender und eigene Adressen für die Absenderprüfung. Fehlen sie, gilt der alte Stand. */
    private suspend fun refreshPeople() {
        load(SUBJECT_RULES)
        for (key in listOf(CONTACTS, TRUSTED_SENDERS, IDENTITIES)) {
            val old = db.accounts().document(key)
            if (old != null && System.currentTimeMillis() - old.fetchedAt in 0..PEOPLE_AGE_MS) continue
            load(key)
        }
    }

    private suspend fun load(key: String) {
        val result = client()?.get("api/$key", JsonElement.serializer())
        if (result is ServerResult.Success) db.accounts().putDocument(ServerDocumentEntity(key, result.value.toString(), System.currentTimeMillis()))
    }

    private fun rulesOf(accountId: String) = "$SUBJECT_RULES/$accountId"

    /** Diese Adresse nicht mehr anmahnen. Wahr, wenn der Server es übernommen hat. */
    suspend fun trustSender(address: String): Boolean {
        val result = client()?.post("api/$TRUSTED_SENDERS", mapOf("address" to address), STRINGS, JsonElement.serializer()) as? ServerResult.Success ?: return false
        db.accounts().putDocument(ServerDocumentEntity(TRUSTED_SENDERS, result.value.toString(), System.currentTimeMillis()))
        return true
    }

    /** Ändert Einstellungen, die für alle Geräte gelten. Wahr, wenn der Server sie übernommen hat. */
    suspend fun changeSettings(change: JsonObject): Boolean {
        val result = client()?.put("api/settings", change, JsonObject.serializer(), JsonObject.serializer()) as? ServerResult.Success ?: return false
        db.accounts().putDocument(ServerDocumentEntity(SETTINGS, result.value.toString(), System.currentTimeMillis()))
        return true
    }

    private suspend fun storeMutes(mutes: Map<String, JsonObject>) =
        db.accounts().putDocument(ServerDocumentEntity(FOLDER_MUTES, JsonObject(mutes.filterValues { it.isNotEmpty() }).toString(), System.currentTimeMillis()))

    /** Dieser Ordner meldet bis [until] nichts, bei null ab sofort wieder. Wahr, wenn der Server es übernommen hat. */
    suspend fun mute(accountId: String, folder: String, until: Long?): Boolean {
        val change = JsonObject(mapOf("folder" to JsonPrimitive(folder), "until" to (until?.let { JsonPrimitive(it) } ?: JsonNull)))
        val result = client()?.post("api/accounts/${encodePath(accountId)}/folder-mute", change, JsonObject.serializer(), JsonObject.serializer())
        val left = (result as? ServerResult.Success)?.value?.get("folderMutes") as? JsonObject ?: return false
        val all = db.accounts().document(FOLDER_MUTES)?.let { ServerJson.parseToJsonElement(it.json) as? JsonObject }.orEmpty()
        storeMutes(all.mapValues { it.value as? JsonObject ?: JsonObject(emptyMap()) } + (accountId to left))
        return true
    }

    /** Schickt allen Geräten eine Testbenachrichtigung. */
    suspend fun sendTest(): Boolean = client()?.post("api/push/test", JsonObject(emptyMap()), JsonObject.serializer(), JsonObject.serializer()) is ServerResult.Success

    private suspend fun store(listed: List<WireAccount>) {
        val old = db.accounts().everyone().associateBy { it.id }
        val new = listed.mapIndexed { i, account -> account.toEntity(i, old[account.id]) }.filter { it != old[it.id] }
        if (new.isEmpty()) return
        db.useWriterConnection { connection ->
            connection.immediateTransaction {
                db.accounts().upsert(new)
                for (account in new) applier.updateRoles(account.id)
            }
        }
    }

    private suspend fun refreshFolders(accountId: String): SyncOutcome? {
        // Vor dem ersten Bezug holt der sie ohnehin.
        if (db.accounts().sync(accountId)?.cursor == null) return null
        return when (val result = client()?.get("api/changes?account=${encodePath(accountId)}", ChangesPage.serializer())) {
            null -> SyncOutcome.SIGNED_OUT
            is ServerResult.Success -> null.also { if (result.value.ready == true) applier.refreshFolders(accountId, result.value.folders.map { it.toEntity(accountId) }) }
            // Ob das Konto weg ist, klärt der Abgleich.
            is ServerResult.Rejected -> null
            is ServerResult.Failure -> outcomeOf(result)
        }
    }

    private suspend fun accounts(): ServerResult<List<WireAccount>> =
        client()?.get("api/accounts", ListSerializer(WireAccount.serializer())) ?: ServerResult.SignedOut

    companion object {
        const val SETTINGS = ServerSettings.KEY
        const val CONTACTS = "contacts"
        const val TRUSTED_SENDERS = "trusted-senders"
        const val IDENTITIES = "identities"
        const val FOLDER_MUTES = "folder-mutes"
        const val SUBJECT_RULES = "subject-rules"
        private const val PEOPLE_AGE_MS = 3_600_000L
        private val STRINGS = MapSerializer(String.serializer(), String.serializer())
    }
}
