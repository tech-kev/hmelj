package com.hmelj.app.sync

import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.RecalledMail
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.db.RecallStage
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.encodePath
import com.hmelj.app.data.storage.DraftFiles
import java.io.File
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/** Das Zurückholen einer woanders geschriebenen Mail ist zu Ende. Ohne [draftId] hat der Server sie nicht mehr hergegeben. */
data class Recalled(
    val key: String, val draftId: Long?, val open: Boolean,
    /** Sie war beim Zurückholen gerade unterwegs. */
    val maybeSent: Boolean = false,
    /** Ein Server ohne `key` gab sie nur einmal heraus, und die Antwort ging verloren. */
    val withoutFiles: Boolean = false,
)

/**
 * Holt Mails aus der Warteschlange des Servers zurück, auf die Gefahr hin, dass keine Antwort
 * kommt. Ab der ersten Anfrage verschickt der Server sie nicht mehr. Deshalb steht jede mit
 * ihrem `key` in der Datenbank, bevor gefragt wird, und wird auch nach einem Prozessende zu
 * Ende geholt (`schnittstelle.md`, S5). Ein Server, der `key` nicht kennt, gibt sie nur einmal her.
 */
class Recalls(private val db: HmeljDatabase, private val drafts: Drafts, private val files: DraftFiles, private val now: () -> Long) {
    private val dao = db.drafts()
    private val events = MutableSharedFlow<Recalled>(extraBufferCapacity = 8)
    val done: SharedFlow<Recalled> = events

    suspend fun waiting() = dao.recalls().any { it.stage == RecallStage.ASKED && it.draftId == null }

    /** Fragt nach einer Mail und legt die Antwort in eine Datei. Den Umgang mit dem Ergebnis bestimmt der Aufrufer. */
    suspend fun <T> ask(client: ServerClient, row: RecallEntity, handle: suspend (ServerResult<Unit>, File) -> T): T {
        dao.recallAsked(row.key)
        val answer = files.scratch("zurueckgeholt-${row.key}.json")
        return try {
            handle(client.deleteTo("api/scheduled/${encodePath(row.serverId)}?key=${row.key}", answer), answer)
        } finally {
            withContext(Dispatchers.IO) { answer.delete() }
        }
    }

    /** Mails, von denen das Handy nur die Vorschau kennt. @return eine Anfrage blieb ohne Antwort */
    suspend fun fetch(client: ServerClient): ServerResult.Failure? {
        for (row in dao.recalls()) {
            if (row.stage != RecallStage.ASKED || row.draftId != null || row.notBefore > now()) continue
            val halted = ask(client, row) { result, answer -> take(row, result, answer) }
            if (halted != null) return halted
        }
        return null
    }

    private suspend fun take(row: RecallEntity, result: ServerResult<Unit>, answer: File): ServerResult.Failure? {
        when (result) {
            is ServerResult.Success -> {
                val mail = try {
                    RecalledMail.read(answer, files)
                } catch (_: IOException) {
                    // Das Handy ist voll oder die Antwort riss ab. Der Server hat sie noch.
                    dao.recallLater(row.key, now() + pause(row.attempts))
                    return null
                } catch (_: IllegalStateException) {
                    // Gültiges JSON, aber nicht die Antwort des Servers.
                    dao.recallLater(row.key, now() + pause(row.attempts))
                    return null
                }
                val id = drafts.fromPayload(mail.fields, mail.files, row.key, mail.unclear)
                events.emit(Recalled(row.key, id, row.open, mail.unclear))
            }
            is ServerResult.Rejected -> when {
                result.status >= 500 || result.status == 429 || result.status == 409 -> dao.recallLater(row.key, now() + pause(row.attempts))
                // Ohne `code` antwortet ein Server, der `key` nicht kennt. Hat er sie auf eine frühere Anfrage schon
                // hergegeben, ist der Text aus der Vorschau alles, was bleibt.
                row.asked && result.code != GONE || row.asked && now() - row.createdAt > KEPT_MS -> {
                    val preview = ServerJson.parseToJsonElement(row.preview ?: "{}") as JsonObject
                    val lost = (preview["attachments"] as? JsonArray)?.isNotEmpty() == true
                    val late = result.code == GONE
                    val id = drafts.fromPayload(preview - "attachments", emptyList(), row.key, late)
                    dao.recallDone(row.key)
                    events.emit(Recalled(row.key, id, row.open, late, lost))
                }
                else -> {
                    // Den Grund sagt die Seite selbst (AnnounceRecalls), auch wenn die App dazwischen endet.
                    dao.recallStage(row.key, if (result.status == 404) RecallStage.GONE else RecallStage.REFUSED)
                    events.emit(Recalled(row.key, null, row.open))
                }
            }
            is ServerResult.Failure -> return result
        }
        return null
    }

    /**
     * „Liegt sicher auf dem Handy“, der Server löscht seine Kopie. Hält nichts auf: Ein älterer
     * Server kennt die Adresse nicht, und ohne Bestätigung räumt er nach sieben Tagen selbst auf.
     */
    suspend fun confirm(client: ServerClient) {
        for (row in dao.recalls()) {
            if (row.stage != RecallStage.KEPT || row.notBefore > now()) continue
            val told = client.tell("api/scheduled/${encodePath(row.serverId)}/recalled?key=${row.key}")
            if (told || row.attempts >= MOST_CONFIRMS) dao.recallDone(row.key) else dao.recallLater(row.key, now() + pause(row.attempts))
        }
    }

    private fun pause(attempts: Int) = (FIRST_PAUSE_MS shl attempts.coerceIn(0, 8)).coerceAtMost(LONGEST_MS)

    companion object {
        const val GONE = "scheduled-gone"

        /** Sieben Tage hebt der Server sie auf. Danach sagt „gibt es nicht mehr“ nichts darüber, ob sie hinausging. */
        private const val KEPT_MS = 6L * 86_400_000
        private const val FIRST_PAUSE_MS = 3_000L
        private const val LONGEST_MS = 900_000L
        private const val MOST_CONFIRMS = 12
    }
}
