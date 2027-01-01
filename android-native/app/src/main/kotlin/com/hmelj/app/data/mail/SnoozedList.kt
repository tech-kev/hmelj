package com.hmelj.app.data.mail

import com.hmelj.app.data.actions.ActionKind
import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OutboxEntity
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.db.OutboxTargetEntity
import com.hmelj.app.data.db.SnoozedEntity
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged

/** Eine zurückgestellte Mail, wie der Nutzer sie gerade sieht: Offene Aktionen zählen mit. */
data class SnoozedItem(
    val key: String,
    val accountId: String,
    /** Null, wenn die Mail nicht auf dem Handy ist. */
    val mailId: Long?,
    val sender: String,
    val address: String,
    val subject: String,
    val wakeAt: Long,
    /** Der Eintrag am Server, oder die Aktion, die ihn erst anlegt. */
    val record: SnoozedEntity?,
    val waiting: Long?,
    /** Das Zurückholen ist zuletzt gescheitert. */
    val failed: Boolean = false,
)

/** Alles Zurückgestellte aller Konten, das Nächste zuerst. */
fun snoozedItems(db: HmeljDatabase): Flow<List<SnoozedItem>> = combine(
    db.snoozed().observeAll(), db.outbox().observeOpen(), db.outbox().observeTargets(listOf(ActionKind.SNOOZE, ActionKind.RESNOOZE, ActionKind.WAKE, ActionKind.UNDO)),
) { records, actions, targets -> snoozedItems(db, records, actions.filter { it.state != OutboxState.FAILED }, targets.groupBy { it.outboxId }) }.distinctUntilChanged()

private suspend fun snoozedItems(db: HmeljDatabase, records: List<SnoozedEntity>, actions: List<OutboxEntity>, targets: Map<Long, List<OutboxTargetEntity>>): List<SnoozedItem> {
    val items = LinkedHashMap<String, SnoozedItem>()
    for (record in records) {
        val mailId = record.uid?.let { db.mails().idAt(record.accountId, record.path, it) }
        items[record.id] = SnoozedItem(
            record.id, record.accountId, mailId, record.fromName.ifBlank { record.fromAddress }, record.fromAddress, record.subject, record.wakeAt, record, null, failed = record.error != null,
        )
    }
    for (action in actions) {
        val payload = ActionPayload.of(action.payload)
        fun setTime(wakeAt: Long?) = payload.records.forEach { id -> items.computeIfPresent(id) { _, item -> item.copy(wakeAt = wakeAt ?: item.wakeAt, failed = false) } }
        val about = targets[action.id].orEmpty().mapTo(HashSet()) { it.mailId }
        when (action.kind) {
            ActionKind.WAKE -> {
                payload.records.forEach(items::remove)
                items.values.removeAll { it.mailId in about }
            }
            ActionKind.RESNOOZE -> {
                setTime(payload.wakeAt)
                items.replaceAll { _, item -> if (item.mailId in about) item.copy(wakeAt = payload.wakeAt ?: item.wakeAt) else item }
            }
            ActionKind.SNOOZE -> {
                val mails = targets[action.id].orEmpty()
                val known = mails.map { it.mailId }.chunked(500).flatMap { db.mails().byIds(it) }
                for (mail in known) {
                    items["a${action.id}/${mail.id}"] =
                        SnoozedItem("a${action.id}/${mail.id}", mail.accountId, mail.id, mail.fromName.ifBlank { mail.fromAddress }, mail.fromAddress, mail.subject, payload.wakeAt ?: 0, null, action.id)
                }
            }
            ActionKind.UNDO -> when (payload.ofKind) {
                ActionKind.RESNOOZE -> setTime(payload.wakeBefore)
                ActionKind.WAKE -> records.filter { it.id in payload.records }.forEach { record ->
                    items[record.id] = SnoozedItem(record.id, record.accountId, null, record.fromName.ifBlank { record.fromAddress }, record.fromAddress, record.subject, record.wakeAt, record, null)
                }
                ActionKind.SNOOZE -> items.values.removeAll { it.mailId in about }
            }
        }
    }
    return items.values.sortedWith(compareBy({ it.wakeAt }, { it.key }))
}
