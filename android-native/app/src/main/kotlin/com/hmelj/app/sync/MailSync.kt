package com.hmelj.app.sync

import androidx.room.immediateTransaction
import androidx.room.useWriterConnection
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ServerDocumentEntity
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ChangesPage
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.data.net.WireAccount
import com.hmelj.app.data.net.encodePath
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject

/** Der Abgleich über alle Konten: Kontenliste, Einstellungen und je Konto [AccountSync]. */
class MailSync(private val db: HmeljDatabase, private val client: () -> ServerClient?, private val onAccountGone: suspend () -> Unit = {}) {
    private val applier = ChangeApplier(db)
    private val engine = AccountSync(db, client, applier)

    /** Holt Konten und Einstellungen und danach die Änderungen aller Konten. Das Ergebnis ist das schlechteste davon. */
    suspend fun syncAll(): SyncOutcome {
        val failure = refresh()
        if (failure != null) return failure
        return coroutineScope {
            db.accounts().all().map { account -> async { syncAccount(account.id) } }.awaitAll().maxOrNull() ?: SyncOutcome.DONE
        }
    }

    suspend fun syncAccount(accountId: String): SyncOutcome {
        val outcome = engine.sync(accountId)
        if (outcome != SyncOutcome.GONE) return outcome
        // Erst wenn es auch in der Liste fehlt, ist es wirklich weg.
        val listed = when (val result = accounts()) {
            is ServerResult.Success -> result.value
            is ServerResult.Failure -> return outcomeOf(result)
        }
        if (listed.any { it.id == accountId }) return SyncOutcome.FAILED
        db.accounts().delete(accountId)
        onAccountGone()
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
        val order = ServerJson.decodeFromJsonElement(ServerSettings.serializer(), settings).accountOrder
        store(listed.sortedBy { account -> order.indexOf(account.id).let { if (it < 0) order.size else it } })
        // Erst danach: Einstellungen ohne Konten heißt, dass der Server keine hat.
        db.accounts().putDocument(ServerDocumentEntity(SETTINGS, settings.toString(), System.currentTimeMillis()))
        return coroutineScope { db.accounts().all().map { async { refreshFolders(it.id) } }.awaitAll().firstOrNull { it != null } }
    }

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
        const val SETTINGS = "settings"
    }
}
