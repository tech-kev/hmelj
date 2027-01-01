package com.hmelj.app.data.actions

import androidx.room.immediateTransaction
import androidx.room.useReaderConnection
import androidx.room.useWriterConnection
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.MailAddressEntity
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.db.MailListQuery
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.OutboxEntity
import com.hmelj.app.data.db.OutboxState
import com.hmelj.app.data.db.OutboxTargetEntity
import com.hmelj.app.data.db.OverlayEntity
import com.hmelj.app.data.db.SnoozedEntity
import com.hmelj.app.data.db.SqlQuery
import com.hmelj.app.data.net.ServerSettings
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** Beleg über etwas, das der Nutzer gerade getan hat. Damit lässt es sich zurücknehmen. */
data class Receipt(
    val doing: Doing,
    val mailIds: List<Long>,
    val entries: List<Entry>,
    val folderName: String? = null,
    val wakeAt: Long? = null,
    /** Alles war eine einzige Unterhaltung. */
    val conversation: Boolean = false,
) {
    data class Entry(val action: OutboxEntity, val targets: List<OutboxTargetEntity>)

    val count get() = mailIds.size
}

/** [receipt] null: Es gab nichts zu tun. [withoutFolder]: Ein Konto hat keinen Archiv- oder Spamordner. */
data class Performed(val receipt: Receipt?, val withoutFolder: Boolean = false)

/**
 * Alles, was der Nutzer mit Mails tun kann. Jede Aktion steht danach im Ausgang und wirkt
 * sofort in der Anzeige. Mit dem Server spricht erst der OutboxSender.
 */
class MailActions(
    private val db: HmeljDatabase,
    private val now: () -> Long = System::currentTimeMillis,
    /** Kennung der Serveraufgabe zu einer erledigten Aktion. */
    private val jobOf: (operationId: String) -> String? = { null },
    /** Ab so vielen Mails arbeitet der Server allein weiter. */
    private val jobFrom: Int = JOB_FROM,
    private val onQueued: () -> Unit = {},
) {
    private val touched: MutableSet<Pair<String, String?>> = ConcurrentHashMap.newKeySet()

    /** Ob der Nutzer diese Mail auf diesem Handy schon angefasst hat: seit dem Start der App, oder es steht noch aus. */
    suspend fun knows(mail: MailEntity): Boolean = mail.messageId != null && mail.accountId to mail.messageId in touched || db.outbox().lastTarget(mail.id) != null

    /** Die Zeilen der Liste, für „Alle auswählen“. */
    suspend fun rowsOf(spec: MailListSpec): List<Long> = ids(MailListQuery.rowIds(spec))

    /** Alle Mails hinter diesen Zeilen: bei Unterhaltungen jede davon, die in den gezeigten Ordnern liegt. */
    suspend fun behind(rows: Collection<Long>, threaded: Boolean, folders: Collection<Long>): List<Long> =
        if (!threaded || folders.isEmpty()) rows.toList() else rows.chunked(MANY).flatMap { ids(MailListQuery.behind(it, folders)) }.distinct()

    suspend fun allIn(folders: Collection<Long>, unreadOnly: Boolean = false): List<Long> = if (folders.isEmpty()) emptyList() else ids(MailListQuery.allIn(folders, unreadOnly))

    /** In welchen Ordnern die Mails für den Nutzer liegen. */
    suspend fun foldersOf(mailIds: Collection<Long>): Set<Long> = mailIds.chunked(MANY).flatMap { part -> db.mails().visiblePlaces(part).map { it.folderId } }.toSet()

    private suspend fun ids(query: SqlQuery): List<Long> = db.useReaderConnection { connection ->
        connection.usePrepared(query.sql) { statement ->
            query.args.forEachIndexed { i, arg -> if (arg is Number) statement.bindLong(i + 1, arg.toLong()) else statement.bindText(i + 1, arg as String) }
            buildList { while (statement.step()) add(statement.getLong(0)) }
        }
    }

    /**
     * Welche dieser Mails beim Löschen endgültig weg wären, und in welchen Ordnern der Nutzer sie gerade sieht.
     * Danach wird gefragt, und nur genau das darf [Doing.DELETE_FOR_GOOD] danach löschen.
     */
    suspend fun permanent(mailIds: Collection<Long>): Map<Long, Set<Long>> {
        val always = settings().deleteBehavior != TRASH_BEHAVIOR
        val folders = db.accounts().everyone().flatMap { db.folders().ofAccount(it.id) }
        val trash = folders.filter { it.role == FolderRole.TRASH }.mapTo(HashSet()) { it.id }
        // Ohne Papierkorb gibt es nur endgültig.
        val without = folders.groupBy { it.accountId }.values.filter { all -> all.none { it.id in trash } }.flatten().mapTo(HashSet()) { it.id }
        return mailIds.chunked(MANY).flatMap { db.mails().visiblePlaces(it) }.groupBy({ it.mailId }, { it.folderId })
            .filterValues { places -> always || places.any { it in trash || it in without } }.mapValues { it.value.toSet() }
    }

    /**
     * @param view Die Ordner, in denen der Nutzer die Mails gerade sieht. Bei Gmail verlässt eine Mail nur dieses Label.
     * @param target Zielordner bei [Doing.MOVE].
     * @param confirmed Was der Nutzer bei [Doing.DELETE_FOR_GOOD] bestätigt hat, aus [permanent]. Liegt eine Mail inzwischen woanders, bleibt sie.
     */
    suspend fun perform(
        doing: Doing, mailIds: Collection<Long>, view: Collection<Long> = emptyList(), target: Long? = null, wakeAt: Long? = null, conversation: Boolean = false,
        confirmed: Map<Long, Set<Long>> = emptyMap(),
    ): Performed {
        lateinit var result: Performed
        write { result = enter(Order(doing, view.toSet(), target, wakeAt, confirmed), mailIds.distinct(), UUID.randomUUID().toString()) }
        if (result.receipt == null) return result
        onQueued()
        return result.copy(receipt = result.receipt?.copy(conversation = conversation))
    }

    private class Order(val doing: Doing, val view: Set<Long>, val target: Long?, val wakeAt: Long?, val confirmed: Map<Long, Set<Long>>)

    private suspend fun enter(order: Order, wanted: List<Long>, batch: String): Performed {
        val entries = ArrayList<Receipt.Entry>()
        var withoutFolder = false
        var folderName: String? = null
        val context = Loaded(
            wanted.chunked(MANY).flatMap { db.mails().byIds(it) }.associateBy { it.id },
            wanted.chunked(MANY).flatMap { db.mails().addressesOfAll(it) }.groupBy { it.mailId },
            wanted.chunked(MANY).flatMap { db.mails().visiblePlaces(it) }.groupBy({ it.mailId }, { it.folderId }),
            wanted.chunked(MANY).flatMap { db.mails().overlays(it) }.associateBy { it.mailId },
            order.view, settings(), order.confirmed,
        )
        for ((accountId, mails) in wanted.mapNotNull { context.mails[it] }.groupBy { it.accountId }) {
            val account = db.accounts().byId(accountId) ?: continue
            val folders = db.folders().ofAccount(accountId)
            val plan = plan(account, folders, order.doing, order.target, order.wakeAt)
            if (plan == null) {
                withoutFolder = true
                continue
            }
            folderName = plan.payload.targetName ?: folderName
            val targets = mails.mapNotNull { mail -> target(context, plan, mail)?.let { mail to it } }
            entries += queue(account.id, batch, plan, context, targets.map { it.second })
            if (order.doing == Doing.DELETE && context.settings.markReadOnDelete) {
                // Das Löschen selbst ist ein Verschieben, und das lässt sie ungelesen.
                val read = requireNotNull(plan(account, folders, Doing.READ, null, null)).let { it.copy(payload = it.payload.copy(doing = Doing.DELETE.name, aside = true)) }
                entries += queue(account.id, batch, read, context, targets.mapNotNull { target(context, read, it.first) })
            }
        }
        if (entries.isEmpty()) return Performed(null, withoutFolder)
        return Performed(Receipt(order.doing, entries.flatMap { entry -> entry.targets.map { it.mailId } }.distinct(), entries, folderName, order.wakeAt), withoutFolder)
    }

    /** Eine Mail, von der die App nur aus einer Benachrichtigung weiß. */
    suspend fun performUnknown(doing: Doing, accountId: String, mail: MailAddress, subject: String): Boolean {
        val account = db.accounts().byId(accountId) ?: return false
        val plan = plan(account, db.folders().ofAccount(accountId), doing, null, null) ?: return false
        write { enqueue(accountId, UUID.randomUUID().toString(), plan.kind, plan.payload.copy(unknown = mail, subject = subject), emptyList()) }
        onQueued()
        return true
    }

    // Zurückgestelltes

    suspend fun resnooze(snoozed: SnoozedEntity, wakeAt: Long): Receipt = onRecord(
        snoozed, Doing.RESNOOZE, ActionKind.RESNOOZE, ActionPayload(Doing.RESNOOZE.name, wakeAt = wakeAt, wakeBefore = snoozed.wakeAt, records = listOf(snoozed.id), subject = snoozed.subject), null,
    )

    /** „Jetzt zurückholen“. */
    suspend fun wake(snoozed: SnoozedEntity): Receipt {
        val home = db.folders().ofAccount(snoozed.accountId).firstOrNull { it.path == snoozed.homePath }
        val mail = snoozed.uid?.let { db.mails().idAt(snoozed.accountId, snoozed.path, it) }?.let { db.mails().byId(it) }
        val target = if (mail == null || home == null) null else {
            val places = db.mails().visiblePlaces(listOf(mail.id)).map { it.folderId }
            OutboxTargetEntity(
                0, mail.id, toFolderId = home.id, stays = db.accounts().byId(mail.accountId)?.kind == AccountKind.GMAIL, path = snoozed.path, uid = snoozed.uid, messageId = mail.messageId,
                before = MailBefore(places, mail.seen, mail.flagged).encode(),
            )
        }
        return onRecord(snoozed, Doing.WAKE, ActionKind.WAKE, ActionPayload(Doing.WAKE.name, records = listOf(snoozed.id), subject = snoozed.subject), target)
    }

    private suspend fun onRecord(snoozed: SnoozedEntity, doing: Doing, kind: String, payload: ActionPayload, target: OutboxTargetEntity?): Receipt {
        lateinit var entry: Receipt.Entry
        write { entry = enqueue(snoozed.accountId, UUID.randomUUID().toString(), kind, payload, listOfNotNull(target)) }
        onQueued()
        return Receipt(doing, listOfNotNull(target?.mailId), listOf(entry), wakeAt = payload.wakeAt)
    }

    /** Eine andere Zeit für eine Mail, die der Server noch nicht als zurückgestellt führt. Was im selben Zug zurückgestellt wurde, behält seine. */
    suspend fun changeWaitingSnooze(outboxId: Long, mailId: Long, wakeAt: Long) = changeWaiting(outboxId, mailId) { action, target, sent ->
        if (sent) enqueue(action.accountId, UUID.randomUUID().toString(), ActionKind.RESNOOZE, ActionPayload(Doing.RESNOOZE.name, wakeAt = wakeAt), listOf(target.copy(vanishes = false, fromFolderId = null)))
        else enqueue(action.accountId, UUID.randomUUID().toString(), ActionKind.SNOOZE, ActionPayload.of(action.payload).copy(wakeAt = wakeAt), listOf(target))
    }

    /** „Jetzt zurückholen“ für eine Mail, die der Server noch nicht als zurückgestellt führt. */
    suspend fun wakeWaiting(outboxId: Long, mailId: Long) = changeWaiting(outboxId, mailId) { action, target, sent ->
        if (sent) enqueue(action.accountId, UUID.randomUUID().toString(), ActionKind.WAKE, ActionPayload(Doing.WAKE.name), listOf(restoring(target).copy(returned = null)))
    }

    /** War das Zurückstellen nie unterwegs, kommt die Mail einfach heraus. Sonst folgt etwas Eigenes, und der Eintrag des Servers klärt sich erst beim Senden. */
    private suspend fun changeWaiting(outboxId: Long, mailId: Long, then: suspend (OutboxEntity, OutboxTargetEntity, sent: Boolean) -> Unit) {
        write {
            val action = db.outbox().byId(outboxId) ?: return@write
            val target = db.outbox().targets(outboxId).firstOrNull { it.mailId == mailId } ?: return@write
            val sent = action.state != OutboxState.WAITING || action.attempts > 0
            if (!sent) db.outbox().takeOut(outboxId, listOf(mailId))
            then(action, target, sent)
        }
        onQueued()
    }

    // Rückgängig und Postausgang

    /**
     * Nimmt zurück, was [receipt] belegt. Was noch nie unterwegs war, fällt einfach weg. Sonst
     * folgt eine eigene Aktion: Der Server weiß, was er wirklich geändert hat.
     */
    suspend fun undo(receipt: Receipt) {
        write {
            val batch = UUID.randomUUID().toString()
            // Das Letzte zuerst.
            for ((action, targets) in receipt.entries.asReversed()) {
                val current = db.outbox().byId(action.id)
                if (current != null && current.state == OutboxState.WAITING && current.attempts == 0) {
                    db.outbox().remove(current.id)
                    continue
                }
                if (current?.state == OutboxState.FAILED) db.outbox().remove(current.id)
                val payload = ActionPayload.of(current?.payload ?: action.payload)
                if (current?.state == OutboxState.WAITING && payload.stumbles > 0) {
                    // Auf ihre Antwort zu warten, kann dauern. Der Server hebt sie an ihrer Kennung auf, ob er sie kennt oder nicht.
                    // Nur eine Serveraufgabe ohne Kennung muss selbst noch nachsehen, ob es sie gibt.
                    if (action.kind == ActionKind.JOB && payload.jobId == null) db.outbox().hold(current.id, 0) else db.outbox().remove(current.id)
                }
                val here = targets.map { it.mailId }.chunked(MANY).flatMap { db.mails().byIds(it) }.mapTo(HashSet()) { it.id }
                enqueue(
                    action.accountId, batch,
                    when {
                        action.kind != ActionKind.JOB -> ActionKind.UNDO
                        // Markierungen nimmt der Server nicht selbst zurück.
                        payload.op == "flags" -> ActionKind.JOB
                        else -> ActionKind.JOB_UNDO
                    },
                    ActionPayload(
                        doing = payload.doing, of = action.operationId, ofKind = action.kind, subject = payload.subject, records = payload.records, wakeBefore = payload.wakeBefore,
                        jobId = (payload.jobId ?: jobOf(action.operationId)).takeIf { payload.op != "flags" }, op = payload.op, add = payload.remove, remove = payload.add, total = payload.total,
                        aside = payload.aside,
                    ),
                    targets.filter { it.mailId in here }.map(::restoring),
                )
            }
        }
        onQueued()
    }

    private fun restoring(target: OutboxTargetEntity): OutboxTargetEntity {
        val before = MailBefore.of(target.before)
        val moves = target.toFolderId != null || target.fromFolderId != null || target.vanishes
        return target.copy(
            seen = if (target.seen == null) null else before.seen,
            flagged = if (target.flagged == null) null else before.flagged,
            returned = if (target.returned == null) null else before.returnedAt ?: 0,
            fromFolderId = null, toFolderId = null, stays = false, vanishes = false, restores = moves,
        )
    }

    /** Im Postausgang: etwas, das noch wartet, nicht mehr tun. */
    suspend fun cancel(batch: String) {
        val actions = db.outbox().ofBatch(batch)
        val undoable = actions.filter { it.kind !in listOf(ActionKind.UNDO, ActionKind.JOB_UNDO) }
        // Eine Rücknahme, die schon unterwegs war, lässt sich nicht aufhalten.
        for (action in actions - undoable.toSet()) if (action.attempts == 0 || action.state == OutboxState.FAILED) db.outbox().remove(action.id)
        val (failed, waiting) = undoable.partition { it.state == OutboxState.FAILED }
        failed.forEach { db.outbox().remove(it.id) }
        if (waiting.isNotEmpty()) undo(Receipt(Doing.of(ActionPayload.of(waiting.first().payload).doing) ?: Doing.MOVE, emptyList(), waiting.map { Receipt.Entry(it, db.outbox().targets(it.id)) }))
    }

    /** „Verstanden“: Gescheitertes wirkt schon nicht mehr, es verschwindet nur aus dem Postausgang. */
    suspend fun acknowledge(batch: String) = db.outbox().ofBatch(batch).filter { it.state == OutboxState.FAILED }.forEach { db.outbox().remove(it.id) }

    /** Im Postausgang: etwas Gescheitertes noch einmal, aber nur, was noch nicht erledigt ist. Für den Server ist es eine neue Aktion. */
    suspend fun again(batch: String) {
        write {
            for (action in db.outbox().ofBatch(batch).filter { it.state == OutboxState.FAILED }) {
                val targets = db.outbox().targets(action.id)
                val payload = ActionPayload.of(action.payload)
                val doing = Doing.of(payload.doing)
                db.outbox().remove(action.id)
                if (doing == null || targets.isEmpty() || payload.of != null || action.kind == ActionKind.RESNOOZE || action.kind == ActionKind.WAKE) {
                    enqueue(action.accountId, batch, action.kind, payload.copy(jobId = null, jobsBefore = null, done = 0, failed = 0), targets)
                    continue
                }
                // Neu geplant nach dem, wie die Mails jetzt daliegen.
                val before = targets.associate { it.mailId to MailBefore.of(it.before).folders.toSet() }
                val view = targets.mapNotNullTo(HashSet()) { it.fromFolderId }.ifEmpty { before.values.flatten().toSet() }
                enter(Order(doing, view, targets.firstNotNullOfOrNull { it.toFolderId }, payload.wakeAt, before), targets.map { it.mailId }, batch)
            }
        }
        onQueued()
    }

    // Planen

    private class Loaded(
        val mails: Map<Long, MailEntity>, val addresses: Map<Long, List<MailAddressEntity>>, val visible: Map<Long, List<Long>>, val overlays: Map<Long, OverlayEntity>,
        val view: Set<Long>, val settings: ServerSettings, val confirmed: Map<Long, Set<Long>>,
    )

    private data class Plan(val doing: Doing, val kind: String, val payload: ActionPayload, val gmail: Boolean, val folders: Map<Long, FolderEntity>, val destination: FolderEntity?, val archive: Set<Long>, val trash: Long?)

    /** Null, wenn dem Konto der nötige Ordner fehlt. */
    private fun plan(account: AccountEntity, folders: List<FolderEntity>, wanted: Doing, target: Long?, wakeAt: Long?): Plan? {
        fun role(name: String) = folders.firstOrNull { it.role == name }
        val archive = role(FolderRole.ARCHIVE)
        // Wie im Web: Wer in den Archivordner verschiebt, archiviert.
        val doing = if (wanted == Doing.MOVE && target != null && target == archive?.id) Doing.ARCHIVE else wanted
        val trash = role(FolderRole.TRASH)
        val destination = when (doing) {
            Doing.ARCHIVE -> archive ?: return null
            Doing.SPAM -> role(FolderRole.SPAM) ?: return null
            Doing.UNARCHIVE, Doing.NOT_SPAM -> role(FolderRole.INBOX) ?: return null
            Doing.MOVE -> folders.firstOrNull { it.id == target } ?: return null
            Doing.DELETE -> trash ?: return null
            else -> null
        }
        val payload = ActionPayload(doing = doing.name, targetName = destination?.name)
        val (kind, details) = when (doing) {
            Doing.ARCHIVE, Doing.UNARCHIVE -> ActionKind.REFILE to payload.copy(box = "archive", revert = doing == Doing.UNARCHIVE)
            Doing.SPAM, Doing.NOT_SPAM -> ActionKind.REFILE to payload.copy(box = "junk", revert = doing == Doing.NOT_SPAM)
            Doing.MOVE, Doing.DELETE -> ActionKind.MOVE to payload.copy(target = destination?.path)
            Doing.DELETE_FOR_GOOD -> ActionKind.DELETE to payload
            Doing.READ -> ActionKind.FLAGS to payload.copy(add = listOf(SEEN))
            Doing.UNREAD -> ActionKind.FLAGS to payload.copy(remove = listOf(SEEN))
            Doing.STAR -> ActionKind.FLAGS to payload.copy(add = listOf(FLAGGED))
            Doing.UNSTAR -> ActionKind.FLAGS to payload.copy(remove = listOf(FLAGGED))
            Doing.SNOOZE -> ActionKind.SNOOZE to payload.copy(wakeAt = requireNotNull(wakeAt))
            Doing.RETURNED_DONE -> ActionKind.RETURNED_DONE to payload
            Doing.RESNOOZE, Doing.WAKE -> error("Gilt Einträgen, nicht Mails")
        }
        return Plan(doing, kind, details, account.kind == AccountKind.GMAIL, folders.associateBy { it.id }, destination, archive?.let { below(it, folders) }.orEmpty(), trash?.id)
    }

    /** Null, wenn es an dieser Mail nichts zu tun gibt. */
    private suspend fun target(loaded: Loaded, plan: Plan, mail: MailEntity): OutboxTargetEntity? {
        val overlay = loaded.overlays[mail.id]
        val seen = overlay?.seen ?: mail.seen
        val flagged = overlay?.flagged ?: mail.flagged
        val returnedAt = (overlay?.returned ?: mail.returnedAt)?.takeIf { it != 0L }
        val visible = loaded.visible[mail.id].orEmpty()
        val doing = plan.doing
        val base = OutboxTargetEntity(
            0, mail.id, messageId = mail.messageId, before = MailBefore(visible, seen, flagged, returnedAt, mail.returnedIds).encode(),
            // Wer sie markiert oder wegräumt, hat sie gesehen.
            returned = if (returnedAt != null && doing !in listOf(Doing.READ, Doing.UNREAD, Doing.UNSTAR)) 0 else null,
        )
        val views = visible.filter { plan.folders[it]?.role in VIEWS }
        // Das Label, das die Mail verlässt: das gezeigte, sonst der Posteingang, sonst irgendein echtes.
        val from = (visible - views.toSet()).let { real -> real.firstOrNull { it in loaded.view } ?: if (loaded.view.any { it in views }) null else real.firstOrNull { plan.folders[it]?.role == FolderRole.INBOX } ?: real.firstOrNull() }
        val destination = plan.destination
        val target = when (doing) {
            Doing.READ -> if (seen) return null else base.copy(seen = true)
            Doing.UNREAD -> if (!seen) return null else base.copy(seen = false)
            Doing.STAR, Doing.UNSTAR -> {
                val star = doing == Doing.STAR
                if (flagged == star) return null
                // Gmails „Markiert“ ist ein eigener Ordner und folgt dem Stern.
                val starred = plan.folders.values.firstOrNull { plan.gmail && it.role == FolderRole.FLAGGED }?.id
                base.copy(flagged = star, toFolderId = starred.takeIf { star }, stays = star && starred != null, fromFolderId = starred.takeIf { !star })
            }
            Doing.RETURNED_DONE -> if (returnedAt == null) return null else base
            Doing.SNOOZE -> when {
                !plan.gmail -> base.copy(vanishes = true)
                from != null -> base.copy(fromFolderId = from)
                else -> base
            }
            Doing.DELETE -> if (requireNotNull(destination).id in visible) return null else base.copy(toFolderId = destination.id)
            Doing.DELETE_FOR_GOOD -> if (visible.isEmpty() || loaded.confirmed[mail.id] != visible.toSet()) return null else base.copy(vanishes = true)
            else -> {
                requireNotNull(destination)
                if (visible.any { if (doing == Doing.ARCHIVE) it in plan.archive && !(plan.gmail && it in views) else it == destination.id } && !plan.gmail) return null
                when {
                    !plan.gmail || doing == Doing.SPAM || doing == Doing.NOT_SPAM -> base.copy(toFolderId = destination.id)
                    from == null -> base.copy(toFolderId = destination.id, stays = true)
                    from == destination.id || (doing == Doing.ARCHIVE && from in plan.archive) -> return null
                    else -> base.copy(fromFolderId = from, toFolderId = destination.id)
                }
            }
        }
        return address(loaded, plan, target)
    }

    /** Unter welcher Adresse die Aktion die Mail nennt. Null, wenn es keine gibt: Dann weiß auch der Server nichts von ihr. */
    private suspend fun address(loaded: Loaded, plan: Plan, target: OutboxTargetEntity): OutboxTargetEntity? {
        // Endgültig nur dort, wo der Nutzer sie gesehen hat.
        val confirmed = loaded.confirmed[target.mailId].takeIf { plan.doing == Doing.DELETE_FOR_GOOD }
        val places = loaded.addresses[target.mailId].orEmpty().let { all -> if (confirmed == null) all else all.filter { it.folderId in confirmed }.ifEmpty { all } }
        val marked = target.flagged != null || target.fromFolderId == null
        val leaving = places.firstOrNull { !marked && it.folderId == target.fromFolderId }
        val place = leaving
            ?: places.filter { it.uid != null }.minByOrNull { if (it.folderId in loaded.view) 0 else if (plan.folders[it.folderId]?.role == FolderRole.INBOX) 1 else 2 }
            ?: places.firstOrNull()
        val folder = place?.let { plan.folders[it.folderId] }
        if (folder == null) {
            // Der Server hat sie gerade an einen Ort gelegt, den die App noch nicht kennt. Er findet sie an ihrer Kennung.
            val last = db.outbox().lastTarget(target.mailId)?.takeIf { it.path.isNotEmpty() } ?: return null
            return target.copy(path = last.path, uid = last.uid, uidValidity = last.uidValidity)
        }
        // Der Ordner wird gerade neu nummeriert: Die alte Nummer gehört vielleicht schon einer anderen Mail. Die neue kommt vor dem Senden.
        if (!place.confirmed) return target.copy(path = folder.path)
        return target.copy(path = folder.path, uid = place.uid, uidValidity = folder.uidValidity)
    }

    private suspend fun queue(accountId: String, batch: String, plan: Plan, loaded: Loaded, targets: List<OutboxTargetEntity>): List<Receipt.Entry> {
        if (targets.isEmpty()) return emptyList()
        // Ein Label ohne Nummern kann eine Serveraufgabe nicht nennen.
        fun hasNumber(target: OutboxTargetEntity) = target.uid != null || loaded.addresses[target.mailId].orEmpty().any { it.uid != null && plan.folders[it.folderId]?.path == target.path }
        if (targets.size >= jobFrom && plan.kind in JOB_KINDS && targets.all(::hasNumber)) {
            val op = when (plan.kind) {
                ActionKind.DELETE -> "delete"
                ActionKind.FLAGS -> "flags"
                else -> "move"
            }
            return listOf(enqueue(accountId, batch, ActionKind.JOB, plan.payload.copy(op = op, target = plan.destination?.path, total = targets.size), targets))
        }
        return targets.chunked(PER_ACTION).map { enqueue(accountId, batch, plan.kind, plan.payload, it) }
    }

    private suspend fun enqueue(accountId: String, batch: String, kind: String, payload: ActionPayload, targets: List<OutboxTargetEntity>): Receipt.Entry {
        val action = OutboxEntity(operationId = UUID.randomUUID().toString(), accountId = accountId, kind = kind, payload = payload.encode(), batch = batch, createdAt = now())
        val numbered = if (kind == ActionKind.UNDO) targets else targets.mapIndexed { i, target -> target.copy(position = i) }
        targets.forEach { touched += accountId to it.messageId }
        return Receipt.Entry(action.copy(id = db.outbox().enqueue(action, numbered)), numbered)
    }

    private suspend fun settings(): ServerSettings = ServerSettings.of(db.accounts().document(ServerSettings.KEY)?.json)

    private suspend fun write(block: suspend () -> Unit) = db.useWriterConnection { connection -> connection.immediateTransaction { block() } }

    companion object {
        const val SEEN = "\\Seen"
        const val FLAGGED = "\\Flagged"
        const val TRASH_BEHAVIOR = "trash"

        /** Ab so vielen Mails arbeitet der Server allein weiter. */
        const val JOB_FROM = 500

        /** Mehr nimmt der Server je Aktion nicht an. */
        const val PER_ACTION = 100
        private const val MANY = 500
        private val JOB_KINDS = setOf(ActionKind.DELETE, ActionKind.FLAGS, ActionKind.MOVE, ActionKind.REFILE)

        /** Bei Gmail nur andere Ansichten derselben Mails. Aus ihnen verschwindet nichts. */
        private val VIEWS = setOf(FolderRole.ALL, FolderRole.FLAGGED, FolderRole.IMPORTANT)

        /** [top] und alles darunter. */
        fun below(top: FolderEntity, folders: List<FolderEntity>): Set<Long> {
            val found = linkedSetOf(top.path)
            do {
                val more = folders.filter { it.parentPath in found && it.path !in found }.map { it.path }
                found += more
            } while (more.isNotEmpty())
            return folders.filter { it.path in found }.mapTo(HashSet()) { it.id }
        }
    }
}
