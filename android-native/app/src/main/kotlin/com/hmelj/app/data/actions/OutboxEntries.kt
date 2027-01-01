package com.hmelj.app.data.actions

import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OutboxEntity
import com.hmelj.app.data.db.OutboxError
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.db.OutboxSummary
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged

/** Eine Zeile im Postausgang: alles, was der Nutzer in einem Zug getan hat. */
data class OutboxEntry(
    val batch: String,
    val accountIds: Set<String>,
    val doing: Doing?,
    /** Eine Rücknahme, die selbst noch zum Server muss. */
    val undo: Boolean,
    val failed: Boolean,
    /** Siehe OutboxError, nur bei [failed] und wenn es am Handy selbst liegt. */
    val error: String?,
    /** Sie wartet, weil der Server gerade an ihr mehrmals gescheitert ist. */
    val stuck: Boolean,
    val running: Boolean,
    val count: Int,
    val subject: String,
    val sender: String,
    val targetName: String?,
    val wakeAt: Long?,
    /** Eine Serveraufgabe meldet, wie weit sie ist. */
    val progress: Pair<Int, Int>?,
    /** Bei [failed]: wie viele Mails derselben Aktion erledigt sind. */
    val succeeded: Int,
    val mailIds: List<Long>,
    /** Wo die erste Mail jetzt wieder liegt, nur bei [failed]. */
    val home: String?,
) {
    /** Gescheitertes und Wartendes aus demselben Zug sind zwei Zeilen. */
    val key get() = if (failed) "$batch!" else batch
}

/** Gescheitertes zuerst, dann in der Reihenfolge, in der es hinausgeht. */
fun outboxEntries(db: HmeljDatabase): Flow<List<OutboxEntry>> = combine(db.outbox().observeOpen(), db.outbox().observeSummaries()) { actions, summaries ->
    val known = summaries.associateBy { it.outboxId }
    actions.groupBy { it.batch.ifEmpty { it.operationId } to (it.state == OutboxState.FAILED) }
        .map { (key, group) -> entry(db, key.first, key.second, group, known) }.sortedByDescending { it.failed }
}.distinctUntilChanged()

/** Ein, zwei Aussetzer kommen vor, etwa während der Server neu startet. */
private const val STUCK_AFTER = 3

private suspend fun entry(db: HmeljDatabase, batch: String, failed: Boolean, whole: List<OutboxEntity>, known: Map<Long, OutboxSummary>): OutboxEntry {
    // Beiwerk nennt dieselben Mails noch einmal.
    val group = whole.filterNot { ActionPayload.of(it.payload).aside }.ifEmpty { whole }
    val payloads = group.map { ActionPayload.of(it.payload) }
    val first = payloads.first()
    val summary = group.firstNotNullOfOrNull { known[it.id] }
    val mailIds = if (failed) group.flatMap { db.outbox().targets(it.id) }.map { it.mailId } else emptyList()
    val jobs = payloads.filter { it.total > 0 }
    val stuck = !failed && payloads.any { it.stumbles >= STUCK_AFTER }
    return OutboxEntry(
        batch = batch,
        accountIds = group.mapTo(LinkedHashSet()) { it.accountId },
        doing = Doing.of(first.doing),
        undo = first.of != null,
        failed = failed,
        error = group.firstNotNullOfOrNull { it.error }.takeIf { failed || it == OutboxError.PHONE_FULL || (it == OutboxError.PHONE && stuck) },
        stuck = stuck,
        running = whole.any { it.state == OutboxState.RUNNING },
        count = group.sumOf { known[it.id]?.count ?: 0 }.coerceAtLeast(1),
        subject = summary?.subject ?: first.subject,
        sender = summary?.sender.orEmpty(),
        targetName = first.targetName,
        wakeAt = first.wakeAt,
        progress = if (jobs.isEmpty() || failed) null else jobs.sumOf { it.done } to jobs.sumOf { it.total },
        succeeded = if (failed) jobs.sumOf { it.done } else 0,
        mailIds = mailIds,
        home = mailIds.firstOrNull()?.let { db.mails().folderNameOf(it) },
    )
}
