package com.hmelj.app.sync

import androidx.room.immediateTransaction
import androidx.room.useWriterConnection
import com.hmelj.app.data.actions.ActionKind
import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.actions.MailBefore
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.MailAddressEntity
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
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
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

/** Etwas, das [Outbox] zum Server bringt, in Reihen, die nicht aufeinander warten. */
interface Drain {
    /** Reihen, in denen gerade etwas ansteht. */
    suspend fun lanes(): List<String>

    /** In wie vielen Millisekunden in dieser Reihe wieder etwas dran ist. Null, wenn keine Wartezeit läuft. */
    suspend fun nextIn(lane: String): Long?

    suspend fun drain(lane: String): DrainResult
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
    private enum class Step {
        DONE,
        LATER,
        OFFLINE,
        SIGNED_OUT,

        /** Ein Ordner wird gerade neu nummeriert, erst muss der Abgleich zu Ende. */
        NUMBERS_MISSING,
    }

    @Serializable
    private data class Jobs(val jobs: List<WireJob> = emptyList())

    private val applier = ChangeApplier(db)
    private val running = ConcurrentHashMap<String, Mutex>()

    /** Kennung der Serveraufgabe zu einer Aktion, auch nachdem sie erledigt ist: Zum Zurücknehmen wird sie gebraucht. */
    val jobs = ConcurrentHashMap<String, String>()

    override suspend fun lanes() = db.outbox().accountsWaiting()

    /** In wie vielen Millisekunden für dieses Konto wieder etwas an der Reihe ist. Null, wenn keine Wartezeit läuft. */
    override suspend fun nextIn(lane: String): Long? = (pauses.of(lane) ?: db.outbox().nextDue(now(), lane))?.let { it - now() }

    suspend fun drain(): DrainResult {
        val results = coroutineScope { db.outbox().accountsWaiting().map { id -> async { drain(id) } }.awaitAll() }
        return DrainResult(results.maxOfOrNull { it.state } ?: Drained.EMPTY, results.flatMapTo(HashSet()) { it.touched })
    }

    override suspend fun drain(lane: String): DrainResult = drainAccount(lane)

    /** Je Konto für sich: Antwortet ein Mailserver nicht, warten die anderen nicht mit. */
    private suspend fun drainAccount(accountId: String): DrainResult = running.getOrPut(accountId) { Mutex() }.withLock {
        // Beim letzten Mal mittendrin beendet. Der Server erkennt die Kennung wieder.
        db.outbox().requeueInterrupted(accountId)
        var touched = false
        fun result(state: Drained) = DrainResult(state, if (touched) setOf(accountId) else emptySet())
        val synced = HashSet<Long>()
        while (pauses.of(accountId) == null) {
            val action = db.outbox().nextReady(now(), accountId) ?: break
            val step = try {
                when {
                    ActionPayload.of(action.payload).unreadable -> Step.DONE.also { db.outbox().setState(action.id, OutboxState.FAILED, error = OutboxError.UNREADABLE) }
                    action.kind == ActionKind.JOB || action.kind == ActionKind.JOB_UNDO -> job(action)
                    else -> gate.hold(accountId) { send(action) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Gleich was es ist: Es gehört zu dieser Aktion und hält die anderen nicht auf.
                if (fell(action.id, e)) continue else return@withLock result(Drained.OFFLINE)
            } catch (e: VirtualMachineError) {
                if (fell(action.id, e)) continue else return@withLock result(Drained.OFFLINE)
            }
            when (step) {
                Step.DONE -> touched = true
                Step.LATER -> Unit
                // Liegt es nur an dieser Aktion, hält sie die anderen nicht auf.
                Step.OFFLINE -> silence()?.let { return@withLock result(it) } ?: setAside(action.id)
                Step.SIGNED_OUT -> return@withLock result(Drained.SIGNED_OUT)
                // Hilft der Abgleich nicht, liest der Server den Ordner selbst noch ein.
                Step.NUMBERS_MISSING -> when (if (synced.add(action.id)) sync(accountId) else SyncOutcome.NOT_READY) {
                    SyncOutcome.DONE -> Unit
                    SyncOutcome.OFFLINE -> silence()?.let { return@withLock result(it) } ?: db.outbox().hold(action.id, now() + NUMBERS_PAUSE_MS)
                    SyncOutcome.SIGNED_OUT -> return@withLock result(Drained.SIGNED_OUT)
                    else -> db.outbox().hold(action.id, now() + NUMBERS_PAUSE_MS)
                }
            }
        }
        result(if (accountId in db.outbox().accountsWaiting()) Drained.LATER else Drained.EMPTY)
    }

    private suspend fun silence(): Drained? = client().let { if (it == null) Drained.SIGNED_OUT else silenceOf(it) }

    /** Diese Aktion später, mit wachsender Pause. Andere an denselben Mails warten mit ihr. */
    private suspend fun setAside(id: Long) {
        val payload = ActionPayload.of(db.outbox().byId(id)?.payload ?: return)
        db.outbox().setAside(id, payload.copy(stumbles = payload.stumbles + 1).encode(), now() + pause(payload.stumbles))
    }

    /** Auf dem Handy ging etwas schief. @return Falsch, wenn sich nicht einmal das festhalten ließ. Dann versucht es der Ausgang in wachsenden Abständen. */
    private suspend fun fell(id: Long, cause: Throwable): Boolean = try {
        db.outbox().postpone(id, if (Trouble.of(cause).urgent) OutboxError.PHONE_FULL else OutboxError.PHONE, 0)
        setAside(id)
        true
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        false
    }

    private suspend fun send(action: OutboxEntity): Step {
        val client = client() ?: return Step.SIGNED_OUT
        var payload = ActionPayload.of(action.payload)
        var targets = db.outbox().targets(action.id)
        if (action.attempts == 0) {
            if (action.kind in ON_MAILS && payload.unknown == null) {
                targets = located(action, targets) ?: return Step.NUMBERS_MISSING
                if (action.kind == ActionKind.DELETE) targets = stillConfirmed(action, targets)
                if (targets.isEmpty()) return Step.DONE
            }
            payload = settled(action, payload, targets)
        }
        if (action.kind == ActionKind.RETURNED_DONE && payload.records.isEmpty()) {
            // Der Server führt sie nicht mehr als „Wieder da“. Genau das sollte erreicht werden.
            if (db.outbox().begin(action.id, payload.encode()) > 0) applier.settle(action, targets.map { ActionResult(it.position, ActionResult.DONE, null) }, now())
            return Step.DONE
        }
        if (action.kind in listOf(ActionKind.RESNOOZE, ActionKind.WAKE) && payload.records.isEmpty()) {
            // Das Zurückstellen davor ist gescheitert oder war schon vorbei. Dann gibt es hier nichts zu ändern.
            db.outbox().remove(action.id)
            return Step.DONE
        }
        // Zurückgenommen oder geändert, während sie an die Reihe kam.
        if (db.outbox().begin(action.id, payload.encode(), action.payload) == 0) return Step.LATER
        targets = db.outbox().targets(action.id)
        val sent = action.copy(payload = payload.encode())
        val gmail = db.accounts().byId(action.accountId)?.kind ?: return Step.LATER
        val path = "api/actions?account=${encodePath(action.accountId)}"
        return when (val result = client.post(path, request(action, payload, targets, gmail), ActionRequest.serializer(), ActionAnswer.serializer(), telling = false)) {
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
        // Beim Antippen gab es den Eintrag am Server noch nicht.
        ActionKind.RESNOOZE, ActionKind.WAKE -> if (payload.records.isNotEmpty()) payload else {
            suspend fun id(): String? {
                val folders = db.folders().ofAccount(action.accountId).associate { it.id to it.path }
                val places = targets.flatMap { db.mails().addressesOf(it.mailId) }.map { folders[it.folderId] to it.uid }
                return db.snoozed().ofAccount(action.accountId).firstOrNull { (it.path to it.uid) in places }?.id
            }
            payload.copy(records = listOfNotNull(id() ?: run { loadReminders(action.accountId); id() }))
        }
        else -> payload
    }

    /**
     * Unter welcher Nummer jede Mail jetzt im genannten Ordner liegt. Null, solange der Ordner neu nummeriert wird
     * und die neuen Nummern fehlen: Unter der alten läge eine andere Mail, und der Server hielte sie für die gemeinte.
     */
    private suspend fun located(action: OutboxEntity, targets: List<OutboxTargetEntity>): List<OutboxTargetEntity>? {
        val folders = db.folders().ofAccount(action.accountId)
        val byPath = folders.associateBy { it.path }
        val byId = folders.associateBy { it.id }
        val places = targets.map { it.mailId }.chunked(MANY).flatMap { db.mails().addressesOfAll(it) }.filter { it.uid != null }.groupBy { it.mailId }
        val now = targets.map { target ->
            val all = places[target.mailId].orEmpty()
            val place = all.firstOrNull { it.folderId == byPath[target.path]?.id }
                // Markiert wird sie, wo immer sie liegt. Alles andere muss der Server entscheiden: Am Desktop Gelöschtes bleibt gelöscht.
                ?: all.singleOrNull()?.takeIf { action.kind == ActionKind.FLAGS }
                ?: return@map target
            if (!place.confirmed) return null
            val folder = byId.getValue(place.folderId)
            target.copy(path = folder.path, uid = place.uid, uidValidity = folder.uidValidity)
        }
        for ((old, new) in targets.zip(now)) if (old != new) db.outbox().setAddress(action.id, new.mailId, new.path, new.uid, new.uidValidity)
        return now
    }

    /** Endgültig gelöscht wird nur dort, wo der Nutzer die Mail gesehen hat. Was seitdem woanders liegt, etwa weil die Aktion davor scheiterte, bleibt und wird gemeldet. */
    private suspend fun stillConfirmed(action: OutboxEntity, targets: List<OutboxTargetEntity>): List<OutboxTargetEntity> {
        val folders = db.folders().ofAccount(action.accountId).associate { it.path to it.id }
        val (fine, elsewhere) = targets.partition { folders[it.path] in MailBefore.of(it.before).folders }
        if (elsewhere.isEmpty()) return targets
        write {
            db.outbox().takeOut(action.id, elsewhere.map { it.mailId })
            val id = db.outbox().enqueue(action.copy(id = 0, operationId = UUID.randomUUID().toString()), elsewhere.mapIndexed { i, target -> target.copy(position = i) })
            db.outbox().setState(id, OutboxState.FAILED, error = OutboxError.MOVED)
        }
        return fine
    }

    private suspend fun write(block: suspend () -> Unit) = db.useWriterConnection { connection -> connection.immediateTransaction { block() } }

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
                ActionPayload.of(action.payload).aside -> Step.DONE.also { outbox.remove(action.id) }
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
        val listed = when (val result = client.get("api/jobs", Jobs.serializer(), telling = false)) {
            is ServerResult.Success -> result.value.jobs
            is ServerResult.Failure -> return if (db.outbox().begin(action.id, action.payload) > 0) failed(action, result) else Step.LATER
        }
        val payload = first.copy(jobsBefore = first.jobsBefore ?: listed.map { it.id })
        if (db.outbox().begin(action.id, payload.encode()) == 0) return Step.LATER
        listed.firstOrNull { it.id !in payload.jobsBefore.orEmpty() && it.accountId == action.accountId && it.type == "mail" && it.total == payload.total }
            ?.let { return started(action, payload, it) }
        // Der Nutzer wartet nicht länger auf sie, und angelegt ist sie nicht.
        if (first.stumbles > 0 && db.outbox().takenBack(action.operationId)) return Step.DONE.also { db.outbox().remove(action.id) }

        val groups = gate.hold(action.accountId) { groups(action, payload) }
        if (groups == null) {
            db.outbox().postpone(action.id, null, 0)
            return Step.NUMBERS_MISSING
        }
        if (groups.isEmpty()) return finished(action, payload, null)
        val total = groups.sumOf { it.uids.size }
        db.outbox().setPayload(action.id, payload.copy(total = total).encode())
        val request = JobRequest(
            requireNotNull(payload.op), groups, payload.target, payload.add.ifEmpty { null }, payload.remove.ifEmpty { null }, payload.box.takeIf { it == "archive" && !payload.revert },
        )
        return when (val result = client.post("api/jobs?account=${encodePath(action.accountId)}", request, JobRequest.serializer(), WireJob.serializer(), telling = false)) {
            is ServerResult.Success -> started(action, payload.copy(total = total), result.value)
            is ServerResult.Rejected if result.status == 409 -> {
                // Neu nummeriert. Nach dem Abgleich stimmen die Nummern wieder.
                sync(action.accountId)
                db.outbox().postpone(action.id, null, 0)
                setAside(action.id)
                Step.LATER
            }
            is ServerResult.Failure -> failed(action, result)
        }
    }

    /** Wo die Mails jetzt liegen. Was schon am Ziel ist, bleibt weg. Null wie bei [located]. */
    private suspend fun groups(action: OutboxEntity, payload: ActionPayload): List<JobGroup>? {
        val kind = db.accounts().byId(action.accountId)?.kind ?: AccountKind.IMAP
        val folders = db.folders().ofAccount(action.accountId).associateBy { it.id }
        val targets = db.outbox().targets(action.id).associateBy { it.mailId }
        val named = ArrayList<Pair<OutboxTargetEntity, MailAddressEntity>>()
        for ((mailId, places) in targets.keys.chunked(MANY).flatMap { part -> db.mails().addressesOfAll(part) }.filter { it.uid != null }.groupBy { it.mailId }) {
            val target = targets.getValue(mailId)
            val place = if (payload.op == "delete") {
                val confirmed = MailBefore.of(target.before).folders
                places.firstOrNull { it.folderId in confirmed } ?: continue
            } else {
                places.firstOrNull { folders[it.folderId]?.path == target.path } ?: places.first().takeIf { kind != AccountKind.GMAIL } ?: continue
            }
            if (!place.confirmed) return null
            val folder = folders[place.folderId] ?: continue
            // Am Ziel, oder inzwischen auf einem anderen Gerät gelöscht: Beides gilt.
            if (payload.op == "move" && (folder.path == payload.target || (folder.role == FolderRole.TRASH && folder.path != target.path))) continue
            named += target to place
        }
        // Daran zeigt sich am Ende, was liegen blieb.
        write { for ((target, place) in named) if (folders.getValue(place.folderId).path != target.path) db.outbox().setAddress(action.id, target.mailId, folders.getValue(place.folderId).path, place.uid, null) }
        return named.groupBy({ it.second.folderId }, { it.second }).map { (folderId, places) ->
            JobGroup(folders.getValue(folderId).path, places.map { uidForServer(requireNotNull(it.uid), kind) }, folders.getValue(folderId).uidValidity)
        }
    }

    private suspend fun startUndo(client: ServerClient, action: OutboxEntity, payload: ActionPayload): Step {
        val original = payload.jobId ?: jobs[payload.of.orEmpty()]
        if (db.outbox().begin(action.id, action.payload) == 0) return Step.LATER
        // Sie wurde nie angelegt.
        if (original == null) return finished(action, payload, null)
        return when (val result = client.post("api/jobs/${encodePath(original)}/undo", JsonObject(emptyMap()), JsonObject.serializer(), WireJob.serializer(), telling = false)) {
            is ServerResult.Success -> started(action, payload.copy(undoing = true), result.value)
            is ServerResult.Rejected if result.status == 409 -> Step.LATER.also { db.outbox().postpone(action.id, null, now() + JOB_PAUSE_MS) }
            // Schon zurückgenommen, oder es gibt nichts zurückzunehmen.
            is ServerResult.Rejected if result.status == 400 || result.status == 404 -> finished(action, payload, null)
            is ServerResult.Failure -> failed(action, result)
        }
    }

    private suspend fun started(action: OutboxEntity, payload: ActionPayload, job: WireJob): Step {
        write {
            db.outbox().setPayload(action.id, payload.copy(jobId = job.id, total = job.total, stumbles = 0).encode())
            // Wartet schon eine Rücknahme, braucht sie die Kennung auch in einem neuen Prozess.
            if (action.kind == ActionKind.JOB) for (undo in db.outbox().undoOf(action.accountId)) {
                val waiting = ActionPayload.of(undo.payload)
                if (waiting.of == action.operationId && waiting.jobId == null) db.outbox().setPayload(undo.id, waiting.copy(jobId = job.id).encode())
            }
        }
        if (action.kind == ActionKind.JOB) jobs[action.operationId] = job.id
        db.outbox().postpone(action.id, null, now() + JOB_PAUSE_MS)
        return Step.LATER
    }

    private suspend fun watch(client: ServerClient, action: OutboxEntity, payload: ActionPayload, id: String): Step {
        if (action.kind == ActionKind.JOB) jobs[action.operationId] = id
        if (db.outbox().begin(action.id, action.payload) == 0) return Step.LATER
        val job = when (val result = client.get("api/jobs/${encodePath(id)}", WireJob.serializer(), telling = false)) {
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
        val progress = payload.copy(done = job.done, failed = job.failed, total = job.total, stumbles = 0)
        if (progress != payload) db.outbox().setPayload(action.id, progress.encode())
        db.outbox().postpone(action.id, null, now() + JOB_PAUSE_MS)
        return Step.LATER
    }

    /** Was aus den einzelnen Mails wurde, sagt nur der Abgleich. Bis er durch ist, bleibt die Überlagerung liegen. */
    private suspend fun finished(action: OutboxEntity, payload: ActionPayload, job: WireJob?): Step {
        val synced = sync(action.accountId)
        // Liegt es nicht an der Verbindung, wächst die Pause wie bei jeder anderen Aktion.
        if (synced != SyncOutcome.DONE) return (if (synced == SyncOutcome.SIGNED_OUT) Step.SIGNED_OUT else Step.OFFLINE).also { db.outbox().postpone(action.id, null, 0) }
        if (payload.aside || (job != null && job.failed == 0 && job.status != "failed" && job.status != "interrupted")) return Step.DONE.also { db.outbox().remove(action.id) }
        val targets = db.outbox().targets(action.id)
        // Eine Rücknahme gelingt oder scheitert im Ganzen.
        val left = if (payload.of == null) leftOver(action, payload, targets) else if (job == null) emptySet() else targets.mapTo(HashSet()) { it.mailId }
        if (left.isEmpty()) return Step.DONE.also { db.outbox().remove(action.id) }
        db.outbox().setPayload(action.id, payload.copy(done = targets.size - left.size, failed = left.size, total = targets.size).encode())
        db.outbox().fail(action.id, targets.map { it.mailId } - left, if (job == null) OutboxError.MOVED else OutboxError.REFUSED)
        return Step.DONE
    }

    /** Welche Mails einer Serveraufgabe nach dem Abgleich noch sind, wie sie waren. */
    private suspend fun leftOver(action: OutboxEntity, payload: ActionPayload, targets: List<OutboxTargetEntity>): Set<Long> {
        val folders = db.folders().ofAccount(action.accountId).associate { it.id to it.path }
        val ids = targets.map { it.mailId }
        val mails = ids.chunked(MANY).flatMap { db.mails().byIds(it) }.associateBy { it.id }
        val places = ids.chunked(MANY).flatMap { db.mails().addressesOfAll(it) }.groupBy({ it.mailId }, { it.folderId })
        return targets.filter { target ->
            val mail = mails[target.mailId] ?: return@filter false
            val here = places[target.mailId].orEmpty()
            when (payload.op) {
                "flags" -> here.isNotEmpty() && ((target.seen != null && target.seen != mail.seen) || (target.flagged != null && target.flagged != mail.flagged))
                "delete" -> here.isNotEmpty()
                else -> here.any { folders[it] == target.path }
            }
        }.mapTo(HashSet()) { it.mailId }
    }

    private companion object {
        const val FIRST_PAUSE_MS = 5_000L
        const val LONGEST_PAUSE_MS = 900_000L

        /** So lange, wenn der Server einen Ordner selbst noch einliest. */
        const val NUMBERS_PAUSE_MS = 30_000L

        /** So oft wird der Fortschritt erfragt. */
        const val JOB_PAUSE_MS = 2_000L
        const val ACTION_LIMIT = 100
        const val MANY = 500

        /** Die höchste Nummer, die IMAP kennt. Vergeben wird sie nie. */
        const val NO_SUCH_UID = 4_294_967_295L
        val ON_MAILS = setOf(ActionKind.FLAGS, ActionKind.MOVE, ActionKind.REFILE, ActionKind.DELETE, ActionKind.SNOOZE)
        val KNOWN = setOf(OutboxError.NO_FOLDER, OutboxError.EXPIRED, OutboxError.ACCOUNT_GONE)
    }
}
