package com.hmelj.app.sync

import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.net.ChangesPage
import com.hmelj.app.data.net.RowsPage
import com.hmelj.app.data.net.RowsRequest
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.encodePath
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Wie ein Abgleich ausging. Außer bei [DONE] gilt der bisherige Stand weiter. */
enum class SyncOutcome {
    DONE,

    /** Der Server kennt die Ordner selbst noch nicht. In einer Minute noch einmal. */
    NOT_READY,
    OFFLINE,
    SIGNED_OUT,

    /** Das Konto gibt es für diesen Nutzer nicht mehr. Vor dem Löschen gegenprüfen. */
    GONE,

    /** Server ohne Zwischenspeicher oder zu alt. */
    UNSUPPORTED,
    FAILED,

    /** Kein Platz mehr auf dem Handy. Alles Gespeicherte bleibt, wie es ist. */
    FULL,
}

/**
 * Gleicht ein Konto mit dem Server ab. Der Vertrag steht in server/appSync.js, eine kurze
 * Fassung in test/phone-model.mjs.
 *
 * Jede Antwort wird zusammen mit der Stelle gespeichert, an der es weitergeht. Der Ablauf
 * darf deshalb überall abbrechen, der nächste Aufruf macht genau dort weiter.
 */
class AccountSync(
    private val db: HmeljDatabase,
    /** Null, wenn keine Sitzung gilt. */
    private val client: () -> ServerClient?,
    private val applier: ChangeApplier = ChangeApplier(db),
    private val gate: AccountGate = AccountGate(),
    private val pageSize: Int = 500,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private class Stop(val outcome: SyncOutcome) : Exception(null, null, false, false)

    private val locks = ConcurrentHashMap<String, Mutex>()

    /** @param whole Alle Zeilen neu holen, auch wenn der Stand noch gilt. Beginnt der Vergleich, ruft er [onBegun]. */
    suspend fun sync(accountId: String, whole: Boolean = false, onBegun: suspend () -> Unit = {}): SyncOutcome = locks.getOrPut(accountId) { Mutex() }.withLock {
        val outcome = try {
            if (whole) {
                begin(accountId)
                onBegun()
            }
            run(accountId)
        } catch (stop: Stop) {
            stop.outcome
        }
        val error = if (outcome == SyncOutcome.UNSUPPORTED) SyncError.UNSUPPORTED else null
        if (db.accounts().sync(accountId)?.let { it.error != error } == true) db.accounts().setError(accountId, error)
        outcome
    }

    private fun connected() = client() ?: throw Stop(SyncOutcome.SIGNED_OUT)

    private suspend fun run(accountId: String): SyncOutcome {
        // Ein Stand kann verfallen, während der ganze Vergleich noch läuft. Dann beginnt er von vorn, aber nicht endlos.
        repeat(MAX_FULL) {
            val state = db.accounts().sync(accountId)
            if (state?.fullFolders == null && state?.cursor == null) begin(accountId)
            finishFull(accountId)
            if (pull(accountId)) return SyncOutcome.DONE
            begin(accountId)
        }
        return SyncOutcome.FAILED
    }

    private suspend fun begin(accountId: String) = gate.hold(accountId) {
        val start = changes(accountId, null)
        if (start?.ready != true) throw Stop(SyncOutcome.NOT_READY)
        val folders = start.folders.map { it.toEntity(accountId) }
        val boxes = db.accounts().byId(accountId)?.boxes ?: throw Stop(SyncOutcome.FAILED)
        applier.beginFull(accountId, folders, start.cursor, loadingOrder(folders, boxes), now())
    }

    /** Alle Zeilen der Ordner, die noch fehlen. */
    private suspend fun finishFull(accountId: String) {
        do {
            val more = gate.hold(accountId) {
                val state = db.accounts().sync(accountId)
                val left = decodePaths(state?.fullFolders ?: return@hold false)
                val page = rows(accountId, left, state.fullAfter)
                applier.applyFullPage(accountId, page.rows.map { it.toMail() }, left - page.done.toSet(), page.after, now())
                true
            }
        } while (more)
    }

    /** Holt Änderungen, bis keine mehr da sind. Falsch: Der Stand gilt nicht mehr. */
    private suspend fun pull(accountId: String): Boolean {
        while (true) {
            val page = gate.hold(accountId) {
                val cursor = db.accounts().sync(accountId)?.cursor ?: return@hold null
                changes(accountId, cursor)?.also { applier.apply(accountId, it.toBatch(accountId), now()) }
            } ?: return false
            if (page.more) continue
            fetchMarked(accountId)
            if (page.ready != false) applier.removeUnconfirmed(accountId, page.pending, now())
            return true
        }
    }

    /** Zeilen von Ordnern, die eine Weile nicht in der Liste standen. Sie kommen nicht von selbst. */
    private suspend fun fetchMarked(accountId: String) {
        var left = db.folders().ofAccount(accountId).filter { it.fetchRows }.map { it.path }
        var after: String? = null
        while (left.isNotEmpty()) {
            val (folders, from) = left to after
            val page = gate.hold(accountId) { rows(accountId, folders, from).also { page -> applier.applyFetched(accountId, page.rows.map { it.toMail() }, page.done, now()) } }
            left = left - page.done.toSet()
            after = page.after
        }
    }

    /** Null nur mit [since]: Der Stand gilt nicht mehr. */
    private suspend fun changes(accountId: String, since: String?): ChangesPage? {
        val query = since?.let { "&since=${encodePath(it)}&limit=$pageSize" }.orEmpty()
        return when (val result = connected().get("api/changes?account=${encodePath(accountId)}$query", ChangesPage.serializer())) {
            is ServerResult.Success -> result.value
            is ServerResult.Rejected if result.code == "resync" && since != null -> null
            is ServerResult.Failure -> throw Stop(outcomeOf(result))
        }
    }

    private suspend fun rows(accountId: String, folders: List<String>, after: String?): RowsPage {
        val request = RowsRequest(folders, after, pageSize)
        return when (val result = connected().post("api/changes/rows?account=${encodePath(accountId)}", request, RowsRequest.serializer(), RowsPage.serializer())) {
            is ServerResult.Success -> result.value
            is ServerResult.Failure -> throw Stop(outcomeOf(result))
        }
    }

    private companion object {
        const val MAX_FULL = 3
    }
}

/** Werte von AccountSyncEntity.error. */
object SyncError {
    const val UNSUPPORTED = "unsupported"
}

fun outcomeOf(failure: ServerResult.Failure): SyncOutcome = when (failure) {
    ServerResult.Offline -> SyncOutcome.OFFLINE
    ServerResult.SignedOut -> SyncOutcome.SIGNED_OUT
    is ServerResult.Rejected -> when {
        failure.code == "account-gone" -> SyncOutcome.GONE
        failure.code == "no-cache" -> SyncOutcome.UNSUPPORTED
        // Ältere Server kennen den Weg nicht. Auch ein Proxy kann so antworten, deshalb folgt daraus nur ein Hinweis.
        failure.status == 404 && failure.code == null -> SyncOutcome.UNSUPPORTED
        else -> SyncOutcome.FAILED
    }
}

/** Erst der Posteingang, dann alles in der Reihenfolge des Servers, Spam und Papierkorb zuletzt. */
fun loadingOrder(folders: List<FolderEntity>, boxes: String): List<String> {
    val roles = assignRoles(boxes, folders)
    return folders.filter { it.rows != FolderRows.NONE }.sortedWith(
        compareBy(
            {
                when (roles[it.path]) {
                    FolderRole.INBOX -> 0
                    FolderRole.SPAM, FolderRole.TRASH -> 2
                    else -> 1
                }
            },
            { it.sortRank },
        ),
    ).map { it.path }
}
