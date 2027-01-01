package com.hmelj.app.sync

import com.hmelj.app.data.actions.ActionKind
import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OutboxEntity
import com.hmelj.app.data.db.OutboxError
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.db.OutboxTargetEntity
import com.hmelj.app.data.net.ActionAnswer
import com.hmelj.app.data.net.ActionMail
import com.hmelj.app.data.net.ActionRequest
import com.hmelj.app.data.net.JobGroup
import com.hmelj.app.data.net.JobRequest
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.WireJob
import com.hmelj.app.data.net.encodePath
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Wie es nach einem Durchgang um den Ausgang steht, das Dringendste zuletzt. */
enum class Drained {
    EMPTY,

    /** Etwas wartet noch, auf seine Zeit oder auf eine Serveraufgabe. */
    LATER,
    OFFLINE,
    SIGNED_OUT,
}

/** [touched]: Konten, an denen sich am Server etwas geändert hat. Ein Abgleich holt den Rest. */
data class DrainResult(val state: Drained, val touched: Set<String>)

/** Etwas, das [Outbox] zum Server bringt. */
interface Drain {
    /** In wie vielen Millisekunden wieder etwas an der Reihe ist. Null, wenn keine Wartezeit läuft. */
    suspend fun nextIn(): Long?

    suspend fun drain(): DrainResult
}

/**
 * Bringt den Ausgang zum Server, je Konto eine Aktion nach der anderen. Jede trägt bei jedem
 * Versuch dieselbe Kennung und denselben Inhalt: Kam nur die Antwort nicht an, tut der Server
 * nichts noch einmal und nennt das Ergebnis von damals.
 */
class OutboxSender(
    private val db: HmeljDatabase,
    private val client: () -> ServerClient?,
    private val gate: AccountGate,
    private val sync: suspend (accountId: String) -> SyncOutcome,
    private val loadReminders: suspend (accountId: String) -> Unit,
    private val now: () -> Long = System::currentTimeMillis,
    private val pauses: LoginPauses = LoginPauses(now),
) : Drain {
    private enum class Step { DONE, LATER, OFFLINE, SIGNED_OUT }

    @Serializable
    private data class Jobs(val jobs: List<WireJob> = emptyList())

    private val applier = ChangeApplier(db)
    private val running = Mutex()

    /** Kennung der Serveraufgabe zu einer Aktion, auch nachdem sie erledigt ist: Zum Zurücknehmen wird sie gebraucht. */
    val jobs = ConcurrentHashMap<String, String>()

    override suspend fun nextIn(): Long? = db.outbox().accountsWaiting().mapNotNull { pauses.of(it) ?: db.outbox().nextDue(now(), it) }.minOrNull()?.let { it - now() }

    override suspend fun drain(): DrainResult = running.withLock {
        // Beim letzten Mal mittendrin beendet. Der Server erkennt die Kennung wieder.
        db.outbox().requeueInterrupted()
        val results = coroutineScope { db.outbox().accountsWaiting().map { id -> async { id to drain(id) } }.awaitAll() }
        DrainResult(results.maxOfOrNull { it.second.first } ?: Drained.EMPTY, results.filter { it.second.second }.mapTo(HashSet()) { it.first })
    }

    private suspend fun drain(accountId: String): Pair<Drained, Boolean> {
        var touched = false
        while (pauses.of(accountId) == null) {
            val action = db.outbox().nextReady(now(), accountId) ?: break
            when (if (action.kind == ActionKind.JOB || action.kind == ActionKind.JOB_UNDO) job(action) else gate.hold(accountId) { send(action) }) {
                Step.DONE -> touched = true
                Step.LATER -> Unit
                Step.OFFLINE -> return Drained.OFFLINE to touched
                Step.SIGNED_OUT -> return Drained.SIGNED_OUT to touched
            }
        }
        return (if (accountId in db.outbox().accountsWaiting()) Drained.LATER else Drained.EMPTY) to touched
    }

    private suspend fun send(action: OutboxEntity): Step {
        val client = client() ?: return Step.SIGNED_OUT
        var payload = ActionPayload.of(action.payload)
        val targets = db.outbox().targets(action.id)
        if (action.attempts == 0) payload = settled(action, payload, targets)
        if (action.kind == ActionKind.RETURNED_DONE && payload.records.isEmpty()) {
            // Der Server führt sie nicht mehr als „Wieder da“. Genau das sollte erreicht werden.
            if (db.outbox().begin(action.id, payload.encode()) > 0) applier.settle(action, targets.map { ActionResult(it.position, ActionResult.DONE, null) }, now())
            return Step.DONE
        }
        // Zurückgenommen, während sie an die Reihe kam.
        if (db.outbox().begin(action.id, payload.encode()) == 0) return Step.LATER
        val sent = action.copy(payload = payload.encode())
        val gmail = db.accounts().byId(action.accountId)?.kind ?: return Step.LATER
        val path = "api/actions?account=${encodePath(action.accountId)}"
        return when (val result = client.post(path, request(action, payload, targets, gmail), ActionRequest.serializer(), ActionAnswer.serializer())) {
            is ServerResult.Success -> {
                applier.settle(sent, results(payload, action.kind, targets, result.value), now())
                Step.DONE
            }
            is ServerResult.Failure -> failed(action, result)
        }
    }

    /** Was sich erst beim ersten Versuch entscheidet und danach gleich bleibt. */
    private suspend fun settled(action: OutboxEntity, payload: ActionPayload, targets: List<OutboxTargetEntity>): ActionPayload = when (action.kind) {
        // Der Zielordner kann inzwischen umbenannt sein.
        ActionKind.MOVE -> targets.firstNotNullOfOrNull { it.toFolderId }?.let { id -> db.folders().ofAccount(action.accountId).firstOrNull { it.id == id } }
            ?.let { payload.copy(target = it.path) } ?: payload
        ActionKind.RETURNED_DONE -> {
            suspend fun ids() = targets.mapNotNull { db.mails().byId(it.mailId)?.returnedIds }.flatMap { it.split(',') }.filter { it.isNotEmpty() }.distinct()
            // Nach einer Rücknahme haben die Einträge neue Kennungen.
            payload.copy(records = ids().ifEmpty { loadReminders(action.accountId); ids() }.take(ACTION_LIMIT))
        }
        else -> payload
    }

    private fun request(action: OutboxEntity, payload: ActionPayload, targets: List<OutboxTargetEntity>, accountKind: String) = ActionRequest(
        id = action.operationId, kind = action.kind, at = action.createdAt,
        mails = when {
            action.kind == ActionKind.UNDO -> null
            action.kind == ActionKind.RETURNED_DONE -> payload.records.map { ActionMail(returnedId = it) }
            action.kind in ActionKind.ON_RECORDS -> payload.records.map { ActionMail(snoozeId = it) }
            payload.unknown != null -> payload.unknown.let { listOf(ActionMail(it.folder, uidForServer(it.uid, accountKind), it.uidv, it.messageId)) }
            else -> targets.map { target ->
                // Gmail: Von einem Label ohne eigene Zeilen ist die Nummer nicht bekannt. Mit einer, die es nicht
                // gibt, findet der Server die Mail an ihrer Message-ID. Zwei gleiche nähme er nicht an.
                val uid = target.uid?.let { uidForServer(it, accountKind) } ?: JsonPrimitive(NO_SUCH_UID - target.position)
                ActionMail(target.path, uid, target.uidValidity, target.messageId)
            }
        },
        add = payload.add.ifEmpty { null }.takeIf { action.kind == ActionKind.FLAGS },
        remove = payload.remove.ifEmpty { null }.takeIf { action.kind == ActionKind.FLAGS },
        target = payload.target.takeIf { action.kind == ActionKind.MOVE },
        box = payload.box.takeIf { action.kind == ActionKind.REFILE },
        revert = true.takeIf { action.kind == ActionKind.REFILE && payload.revert },
        wakeAt = payload.wakeAt.takeIf { action.kind == ActionKind.SNOOZE || action.kind == ActionKind.RESNOOZE },
        of = payload.of,
    )

    private fun results(payload: ActionPayload, kind: String, targets: List<OutboxTargetEntity>, answer: ActionAnswer): List<ActionResult> {
        val all = answer.mails.mapIndexed { i, mail ->
            ActionResult(i, mail.status, mail.now?.let { MailAt(it.folder, it.uid?.takeIf { uid -> uid.content != "null" }?.content, it.uidv) }, mail.reason, mail.snoozeId)
        }
        // Zu einer Mail können mehrere Einträge gehören. Sie gelingen alle zusammen.
        if (kind == ActionKind.RETURNED_DONE || payload.ofKind == ActionKind.RETURNED_DONE) {
            val failed = all.firstOrNull { it.status == ActionResult.FAILED }
            return targets.map { failed?.copy(position = it.position) ?: ActionResult(it.position, ActionResult.DONE, null) }
        }
        // Wurde die Aktion nie ausgeführt, nennt ihre Rücknahme keine Mails.
        return all + targets.filter { it.position >= all.size }.map { ActionResult(it.position, ActionResult.CANCELLED, null) }
    }

    private suspend fun failed(action: OutboxEntity, result: ServerResult.Failure): Step {
        val outbox = db.outbox()
        return when (result) {
            ServerResult.Offline -> Step.OFFLINE.also { outbox.postpone(action.id, null, 0) }
            ServerResult.SignedOut -> Step.SIGNED_OUT.also { outbox.postpone(action.id, null, 0) }
            is ServerResult.Rejected -> when {
                pauses.note(action.accountId, result) -> Step.LATER.also { outbox.postpone(action.id, result.code, pauses.of(action.accountId) ?: 0) }
                // Der Mailserver ist gerade nicht da, oder hmelj ist dafür zu alt. Beides geht vorbei.
                result.status >= 500 || result.status == 429 || (result.status == 404 && result.code == null) ->
                    Step.LATER.also { outbox.postpone(action.id, result.code, now() + pause(action.attempts)) }
                else -> Step.DONE.also {
                    outbox.setState(action.id, OutboxState.FAILED, error = result.code?.takeIf { it in KNOWN } ?: OutboxError.REFUSED)
                }
            }
        }
    }

    private fun pause(attempts: Int) = (FIRST_PAUSE_MS shl attempts.coerceAtMost(8)).coerceAtMost(LONGEST_PAUSE_MS)

    // Serveraufgaben

    /** Eine Aufgabe anlegen oder nachsehen, wie weit sie ist. Dazwischen gehen andere Aktionen weiter. */
    private suspend fun job(action: OutboxEntity): Step {
        val client = client() ?: return Step.SIGNED_OUT
        val payload = ActionPayload.of(action.payload)
        if (payload.jobId != null && (action.kind == ActionKind.JOB || payload.undoing)) return watch(client, action, payload, payload.jobId)
        return if (action.kind == ActionKind.JOB) start(client, action, payload) else startUndo(client, action, payload)
    }

    private suspend fun start(client: ServerClient, action: OutboxEntity, first: ActionPayload): Step {
        // Eine Aufgabe hat keine eigene Kennung. Ob die Antwort nur verloren ging, zeigt die Liste.
        val listed = when (val result = client.get("api/jobs", Jobs.serializer())) {
            is ServerResult.Success -> result.value.jobs
            is ServerResult.Failure -> return if (db.outbox().begin(action.id, action.payload) > 0) failed(action, result) else Step.LATER
        }
        val payload = first.copy(jobsBefore = first.jobsBefore ?: listed.map { it.id })
        if (db.outbox().begin(action.id, payload.encode()) == 0) return Step.LATER
        listed.firstOrNull { it.id !in payload.jobsBefore.orEmpty() && it.accountId == action.accountId && it.type == "mail" && it.total == payload.total }
            ?.let { return started(action, payload, it) }

        val groups = groups(action, payload)
        if (groups.isEmpty()) return finished(action, payload, null)
        val total = groups.sumOf { it.uids.size }
        db.outbox().setPayload(action.id, payload.copy(total = total).encode())
        val request = JobRequest(
            requireNotNull(payload.op), groups, payload.target, payload.add.ifEmpty { null }, payload.remove.ifEmpty { null }, payload.box.takeIf { it == "archive" && !payload.revert },
        )
        return when (val result = client.post("api/jobs?account=${encodePath(action.accountId)}", request, JobRequest.serializer(), WireJob.serializer())) {
            is ServerResult.Success -> started(action, payload.copy(total = total), result.value)
            is ServerResult.Rejected if result.status == 409 -> {
                // Neu nummeriert. Nach dem Abgleich stimmen die Nummern wieder.
                sync(action.accountId)
                db.outbox().postpone(action.id, null, now() + FIRST_PAUSE_MS)
                Step.LATER
            }
            is ServerResult.Failure -> failed(action, result)
        }
    }

    /** Wo die Mails jetzt liegen. Was schon am Ziel ist, bleibt weg. */
    private suspend fun groups(action: OutboxEntity, payload: ActionPayload): List<JobGroup> {
        val kind = db.accounts().byId(action.accountId)?.kind ?: AccountKind.IMAP
        val folders = db.folders().ofAccount(action.accountId).associateBy { it.id }
        val targets = db.outbox().targets(action.id).associateBy { it.mailId }
        return targets.keys.chunked(MANY).flatMap { part -> db.mails().addressesOfAll(part) }.filter { it.uid != null }.groupBy { it.mailId }
            .mapNotNull { (mailId, places) -> places.firstOrNull { folders[it.folderId]?.path == targets.getValue(mailId).path } ?: places.first().takeIf { kind != AccountKind.GMAIL } }
            .groupBy { it.folderId }.mapNotNull { (folderId, places) ->
                val folder = folders[folderId]?.takeIf { payload.op != "move" || it.path != payload.target } ?: return@mapNotNull null
                JobGroup(folder.path, places.map { uidForServer(requireNotNull(it.uid), kind) }, folder.uidValidity)
            }
    }

    private suspend fun startUndo(client: ServerClient, action: OutboxEntity, payload: ActionPayload): Step {
        val original = payload.jobId ?: jobs[payload.of.orEmpty()]
        if (db.outbox().begin(action.id, action.payload) == 0) return Step.LATER
        // Sie wurde nie angelegt.
        if (original == null) return finished(action, payload, null)
        return when (val result = client.post("api/jobs/${encodePath(original)}/undo", JsonObject(emptyMap()), JsonObject.serializer(), WireJob.serializer())) {
            is ServerResult.Success -> started(action, payload.copy(undoing = true), result.value)
            is ServerResult.Rejected if result.status == 409 -> Step.LATER.also { db.outbox().postpone(action.id, null, now() + JOB_PAUSE_MS) }
            // Schon zurückgenommen, oder es gibt nichts zurückzunehmen.
            is ServerResult.Rejected if result.status == 400 || result.status == 404 -> finished(action, payload, null)
            is ServerResult.Failure -> failed(action, result)
        }
    }

    private suspend fun started(action: OutboxEntity, payload: ActionPayload, job: WireJob): Step {
        db.outbox().setPayload(action.id, payload.copy(jobId = job.id, total = job.total).encode())
        if (action.kind == ActionKind.JOB) jobs[action.operationId] = job.id
        db.outbox().postpone(action.id, null, now() + JOB_PAUSE_MS)
        return Step.LATER
    }

    private suspend fun watch(client: ServerClient, action: OutboxEntity, payload: ActionPayload, id: String): Step {
        if (action.kind == ActionKind.JOB) jobs[action.operationId] = id
        if (db.outbox().begin(action.id, action.payload) == 0) return Step.LATER
        val job = when (val result = client.get("api/jobs/${encodePath(id)}", WireJob.serializer())) {
            is ServerResult.Success -> result.value
            // Im Web aus der Liste genommen, also vorbei.
            is ServerResult.Rejected if result.status == 404 && result.code == null -> null
            is ServerResult.Failure -> return failed(action, result)
        }
        if (job == null || job.status !in listOf("queued", "running")) return finished(action, payload, job)
        // Schon wieder zurückgenommen: Der Rest braucht gar nicht erst zu geschehen.
        if (action.kind == ActionKind.JOB && db.outbox().undoOf(action.accountId).any { ActionPayload.of(it.payload).of == action.operationId }) {
            client.post("api/jobs/${encodePath(id)}/cancel", JsonObject(emptyMap()), JsonObject.serializer(), JsonObject.serializer())
        }
        val progress = payload.copy(done = job.done, failed = job.failed, total = job.total)
        if (progress != payload) db.outbox().setPayload(action.id, progress.encode())
        db.outbox().postpone(action.id, null, now() + JOB_PAUSE_MS)
        return Step.LATER
    }

    /** Was aus den einzelnen Mails wurde, sagt nur der Abgleich. Bis er durch ist, bleibt die Überlagerung liegen. */
    private suspend fun finished(action: OutboxEntity, payload: ActionPayload, job: WireJob?): Step {
        if (sync(action.accountId) != SyncOutcome.DONE) return Step.LATER.also { db.outbox().postpone(action.id, null, now() + FIRST_PAUSE_MS) }
        if (job == null || (job.failed == 0 && job.status != "failed" && job.status != "interrupted")) db.outbox().remove(action.id)
        else {
            db.outbox().setPayload(action.id, payload.copy(done = job.done, failed = job.failed, total = job.total).encode())
            db.outbox().setState(action.id, OutboxState.FAILED, error = OutboxError.REFUSED)
        }
        return Step.DONE
    }

    private companion object {
        const val FIRST_PAUSE_MS = 5_000L
        const val LONGEST_PAUSE_MS = 900_000L

        /** So oft wird der Fortschritt erfragt. */
        const val JOB_PAUSE_MS = 2_000L
        const val ACTION_LIMIT = 100
        const val MANY = 500

        /** Die höchste Nummer, die IMAP kennt. Vergeben wird sie nie. */
        const val NO_SUCH_UID = 4_294_967_295L
        val KNOWN = setOf(OutboxError.NO_FOLDER, OutboxError.EXPIRED, OutboxError.ACCOUNT_GONE)
    }
}
