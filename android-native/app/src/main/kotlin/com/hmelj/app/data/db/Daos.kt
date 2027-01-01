package com.hmelj.app.data.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Update
import androidx.room.Upsert
import com.hmelj.app.data.actions.ActionPayload
import com.hmelj.app.data.actions.MailBefore
import kotlinx.coroutines.flow.Flow

@Dao
interface AccountDao {
    @Query("SELECT * FROM account WHERE disabled = 0 ORDER BY position, id")
    fun observeAll(): Flow<List<AccountEntity>>

    @Query("SELECT COUNT(*) FROM account")
    suspend fun count(): Int

    @Query("SELECT * FROM account WHERE id = :id")
    suspend fun byId(id: String): AccountEntity?

    @Upsert
    suspend fun upsert(accounts: List<AccountEntity>)

    @Upsert
    suspend fun upsertSync(sync: AccountSyncEntity)

    @Query("SELECT * FROM account_sync WHERE accountId = :accountId")
    suspend fun sync(accountId: String): AccountSyncEntity?

    /** Nur der gezeigten Konten: Abgeschaltete gleicht niemand mehr ab. */
    @Query("SELECT s.* FROM account_sync s JOIN account a ON a.id = s.accountId WHERE a.disabled = 0")
    fun observeSync(): Flow<List<AccountSyncEntity>>

    @Query("SELECT * FROM account WHERE disabled = 0 ORDER BY position, id")
    suspend fun all(): List<AccountEntity>

    /** Auch die abgeschalteten. */
    @Query("SELECT * FROM account")
    suspend fun everyone(): List<AccountEntity>

    @Query("UPDATE account SET offlineScope = :scope WHERE id = :id")
    suspend fun setOfflineScope(id: String, scope: String)

    @Query("UPDATE account_sync SET error = :error WHERE accountId = :accountId")
    suspend fun setError(accountId: String, error: String?)

    @Query("DELETE FROM account WHERE id = :id")
    suspend fun delete(id: String)

    @Upsert
    suspend fun putDocument(document: ServerDocumentEntity)

    @Query("DELETE FROM server_document")
    suspend fun deleteDocuments()

    @Query("SELECT json FROM server_document WHERE `key` = :key")
    fun observeDocument(key: String): Flow<String?>

    @Query("SELECT * FROM server_document WHERE `key` = :key")
    suspend fun document(key: String): ServerDocumentEntity?
}

@Dao
interface FolderDao {
    /** Nur der gezeigten Konten. */
    @Query("SELECT f.* FROM folder f JOIN account a ON a.id = f.accountId WHERE a.disabled = 0 ORDER BY f.accountId, f.sortRank, f.path")
    fun observeAll(): Flow<List<FolderEntity>>

    @Query("SELECT * FROM folder WHERE accountId = :accountId")
    suspend fun ofAccount(accountId: String): List<FolderEntity>

    @Insert
    suspend fun insert(folder: FolderEntity): Long

    @Update
    suspend fun update(folder: FolderEntity)

    @Query("UPDATE folder SET fetchRows = 0 WHERE accountId = :accountId AND path IN (:paths)")
    suspend fun rowsFetched(accountId: String, paths: List<String>)

    /** Zahl des Mailservers, null wenn es den Ordner nicht mehr gibt. */
    @Query("SELECT unread FROM folder WHERE accountId = :accountId AND path = :path")
    suspend fun unreadIn(accountId: String, path: String): Int?

    @Query("DELETE FROM folder WHERE id = :id")
    suspend fun delete(id: Long)

    @Query("UPDATE folder SET unread = MAX(0, unread + :unread), total = MAX(0, total + :total) WHERE id = :id")
    suspend fun adjustCounts(id: Long, unread: Int, total: Int)

    /** Wie sich offene Aktionen auf die Zahlen der Ordner auswirken. Die des Servers kennen sie noch nicht. */
    @Query(
        "SELECT folderId, SUM(CASE WHEN seen THEN 0 ELSE n END) AS unread, SUM(n) AS total FROM (" +
            "SELECT a.folderId, -1 AS n, m.seen FROM overlay o JOIN mail m ON m.id = o.mailId JOIN mail_address a ON a.mailId = m.id " +
            "UNION ALL SELECT a.folderId, 1, COALESCE(o.seen, m.seen) FROM overlay o JOIN mail m ON m.id = o.mailId JOIN mail_address a ON a.mailId = m.id " +
            "WHERE o.moved = 0 AND NOT EXISTS (SELECT 1 FROM overlay_place p WHERE p.folderId = a.folderId AND p.mailId = a.mailId) " +
            "UNION ALL SELECT p.folderId, 1, COALESCE(o.seen, m.seen) FROM overlay_place p JOIN overlay o ON o.mailId = p.mailId JOIN mail m ON m.id = p.mailId WHERE p.shown = 1" +
            ") GROUP BY folderId",
    )
    fun observePending(): Flow<List<FolderChange>>
}

/** Um wie viel offene Aktionen die Zahlen eines Ordners verändern. */
data class FolderChange(val folderId: Long, val unread: Int, val total: Int)

/** Ein Ordner, in dem der Nutzer eine Mail gerade sieht. */
data class VisiblePlace(val mailId: Long, val folderId: Long)

/** Eine Mail so, wie der Abgleich sie wiedererkennt. */
data class KnownMail(val id: Long, val bodyState: Int, val orphanedAt: Long?, val size: Long)

/** Ob eine Benachrichtigung zu dieser Mail noch stimmt. [present]: Sie liegt noch in dem Ordner, um den es ging. */
data class NoticeState(val seen: Boolean, val returned: Boolean, val present: Boolean)

/** Wo eine Mail am Server liegt. */
data class MailPlace(val accountId: String, val path: String, val role: String?, val uid: String)

@Dao
interface MailDao {
    @Insert
    suspend fun insert(mail: MailEntity): Long

    @Update
    suspend fun update(mail: MailEntity)

    @Query("SELECT * FROM mail WHERE id = :id")
    suspend fun byId(id: Long): MailEntity?

    @Query("SELECT * FROM mail WHERE id = :id")
    fun observe(id: Long): Flow<MailEntity?>

    @Query("SELECT id FROM mail WHERE accountId = :accountId LIMIT :limit")
    suspend fun someOf(accountId: String, limit: Int): List<Long>

    @Query("DELETE FROM mail WHERE id IN (:ids)")
    suspend fun deleteAll(ids: List<Long>)

    @Query("SELECT id, bodyState, orphanedAt, size FROM mail WHERE accountId = :accountId AND messageId = :messageId ORDER BY id")
    suspend fun byMessageId(accountId: String, messageId: String): List<KnownMail>

    @Query("SELECT id FROM mail WHERE accountId = :accountId AND messageId = :messageId AND orphanedAt IS NULL ORDER BY id LIMIT 1")
    suspend fun idByMessageId(accountId: String, messageId: String): Long?

    @Query("DELETE FROM mail WHERE id = :id")
    suspend fun delete(id: Long)

    /** Mit offenen Aktionen bleibt eine Mail, sonst ginge die Aktion mit ihr verloren. */
    @Query("SELECT id FROM mail WHERE orphanedAt < :before AND id NOT IN (SELECT mailId FROM outbox_target)")
    suspend fun orphansBefore(before: Long): List<Long>

    @Query("UPDATE mail SET orphanedAt = :at WHERE id = :id")
    suspend fun setOrphaned(id: Long, at: Long?)

    @Query("UPDATE mail SET preview = :preview WHERE id = :id")
    suspend fun setPreview(id: Long, preview: String)

    @Query("UPDATE mail SET bodyState = :state WHERE id = :id")
    suspend fun setBodyState(id: Long, state: Int)

    // Adressen

    @Upsert
    suspend fun upsertAddress(address: MailAddressEntity)

    @Query("SELECT * FROM mail_address WHERE folderId = :folderId AND uid = :uid")
    suspend fun addressByUid(folderId: Long, uid: String): MailAddressEntity?

    @Query("SELECT * FROM mail_address WHERE mailId = :mailId")
    suspend fun addressesOf(mailId: Long): List<MailAddressEntity>

    /** Posteingang und andere feste Ordner zuerst. */
    @Query(
        "SELECT f.accountId, f.path, f.role, a.uid FROM mail_address a JOIN folder f ON f.id = a.folderId WHERE a.mailId = :mailId AND a.uid IS NOT NULL " +
            "ORDER BY f.role IS NOT 'inbox', f.role IS NULL, f.id",
    )
    fun observePlaces(mailId: Long): Flow<List<MailPlace>>

    /** Der Ordner, den ein Suchtreffer nennt: der gewöhnlichste, „Alle Nachrichten“ nur, wenn es keinen anderen gibt. */
    @Query(
        "SELECT f.name FROM mail_address a JOIN folder f ON f.id = a.folderId WHERE a.mailId = :mailId AND f.system = 0 " +
            "ORDER BY f.role IN ('all', 'important', 'flagged'), f.role IS NOT 'inbox', f.id LIMIT 1",
    )
    suspend fun folderNameOf(mailId: Long): String?

    @Query("UPDATE mail_body SET details = :details WHERE mailId = :mailId")
    suspend fun setDetails(mailId: Long, details: String)

    @Query("SELECT EXISTS(SELECT 1 FROM mail_address a JOIN folder f ON f.id = a.folderId WHERE a.mailId = :mailId AND f.role = 'drafts')")
    suspend fun isDraft(mailId: Long): Boolean

    @Query("SELECT a.mailId FROM mail_address a JOIN folder f ON f.id = a.folderId WHERE f.accountId = :accountId AND f.path = :path AND a.uid = :uid")
    suspend fun idAt(accountId: String, path: String, uid: String): Long?

    /** Zu jeder dieser Mails alle aus derselben Unterhaltung, sie selbst eingeschlossen. */
    @Query("SELECT DISTINCT a.mailId AS source, b.mailId AS mailId FROM mail_address a JOIN mail_address b ON b.threadKey = a.threadKey WHERE a.mailId IN (:mailIds)")
    suspend fun conversationsOf(mailIds: List<Long>): List<ConversationMate>

    /** Eigene Aktionen, die der Server noch nicht kennt, zählen mit. */
    @Query(
        "SELECT COALESCE(o.seen, m.seen) AS seen, COALESCE(o.returned, m.returnedAt, 0) != 0 AS returned, EXISTS (" +
            "SELECT 1 FROM mail_address a JOIN folder f ON f.id = a.folderId LEFT JOIN overlay_place p ON p.mailId = a.mailId AND p.folderId = a.folderId " +
            "WHERE a.mailId = m.id AND f.path = :path AND COALESCE(p.shown, COALESCE(o.moved, 0) = 0)) AS present " +
            "FROM mail m LEFT JOIN overlay o ON o.mailId = m.id WHERE m.id = :id",
    )
    suspend fun noticeState(id: Long, path: String): NoticeState?

    @Query("SELECT * FROM mail WHERE id IN (:ids)")
    suspend fun byIds(ids: List<Long>): List<MailEntity>

    @Query("SELECT * FROM mail_address WHERE mailId IN (:ids)")
    suspend fun addressesOfAll(ids: List<Long>): List<MailAddressEntity>

    /** Offene Aktionen zählen mit. */
    @Query(
        "SELECT a.mailId, a.folderId FROM mail_address a WHERE a.mailId IN (:ids) AND NOT EXISTS (SELECT 1 FROM overlay o WHERE o.mailId = a.mailId AND o.moved = 1) " +
            "AND NOT EXISTS (SELECT 1 FROM overlay_place p WHERE p.folderId = a.folderId AND p.mailId = a.mailId) " +
            "UNION ALL SELECT p.mailId, p.folderId FROM overlay_place p WHERE p.mailId IN (:ids) AND p.shown = 1",
    )
    suspend fun visiblePlaces(ids: List<Long>): List<VisiblePlace>

    @Query("SELECT * FROM overlay WHERE mailId IN (:ids)")
    suspend fun overlays(ids: List<Long>): List<OverlayEntity>

    @Query("UPDATE mail SET returnedAt = :at, returnedIds = :ids WHERE id = :id")
    suspend fun setReturned(id: Long, at: Long?, ids: String?)

    @Query("SELECT * FROM mail WHERE returnedAt IS NOT NULL AND accountId = :accountId")
    suspend fun returnedIn(accountId: String): List<MailEntity>

    @Query("UPDATE mail_address SET confirmed = 0 WHERE folderId = :folderId AND confirmed = 1")
    suspend fun unconfirm(folderId: Long)

    @Query("UPDATE mail_address SET confirmed = 0 WHERE confirmed = 1 AND folderId IN (SELECT id FROM folder WHERE accountId = :accountId)")
    suspend fun unconfirmAll(accountId: String)

    @Query("SELECT * FROM mail_address WHERE confirmed = 0 AND folderId IN (SELECT id FROM folder WHERE accountId = :accountId AND path NOT IN (:except))")
    suspend fun unconfirmed(accountId: String, except: List<String>): List<MailAddressEntity>

    @Query("SELECT * FROM mail_address WHERE folderId = :folderId")
    suspend fun addressesIn(folderId: Long): List<MailAddressEntity>

    @Query("UPDATE mail_address SET date = :date, threadKey = :threadKey WHERE mailId = :mailId")
    suspend fun updateAddresses(mailId: Long, date: Long, threadKey: Long)

    @Query("DELETE FROM mail_address WHERE folderId = :folderId AND mailId = :mailId")
    suspend fun deleteAddress(folderId: Long, mailId: Long)

    @Query(
        "DELETE FROM mail_address WHERE mailId = :mailId AND uid IS NULL AND NOT EXISTS (SELECT 1 FROM mail_address a " +
            "JOIN folder f ON f.id = a.folderId WHERE a.mailId = :mailId AND a.uid IS NOT NULL AND f.specialUse = '\\All')",
    )
    suspend fun deleteLabelsWithoutAll(mailId: Long)

    // Texte und Anhänge

    @Upsert
    suspend fun upsertBody(body: MailBodyEntity)

    @Query("SELECT * FROM mail_body WHERE mailId = :mailId")
    suspend fun body(mailId: Long): MailBodyEntity?

    @Query("SELECT * FROM mail_body WHERE mailId = :mailId")
    fun observeBody(mailId: Long): Flow<MailBodyEntity?>

    @Upsert
    suspend fun upsertAttachments(attachments: List<AttachmentEntity>)

    @Query("SELECT * FROM attachment WHERE mailId = :mailId AND inline = 0 ORDER BY position")
    fun observeAttachments(mailId: Long): Flow<List<AttachmentEntity>>

    /** Der Server kann genau diese Mails nicht lesen: zweimal nach zehn Minuten noch einmal, dann täglich. */
    @Query(
        "UPDATE mail SET bodyState = 2, bodyAttempts = bodyAttempts + 1, bodyRetryAt = :now + CASE WHEN bodyAttempts < 2 THEN 600000 ELSE 86400000 END " +
            "WHERE id IN (:ids) AND bodyState != 1",
    )
    suspend fun bodiesFailed(ids: List<Long>, now: Long)

    /**
     * Gerade nicht zu bekommen, obwohl der Mailserver da ist. Dreimal nach einer Minute, dreimal nach zehn, dann
     * täglich: Eine Mail, die nie ankommt, hält so die übrigen nicht auf.
     */
    @Query(
        "UPDATE mail SET bodyState = 2, bodyAttempts = bodyAttempts + 1, " +
            "bodyRetryAt = :now + CASE WHEN bodyAttempts < 3 THEN 60000 WHEN bodyAttempts < 6 THEN 600000 ELSE 86400000 END WHERE id IN (:ids) AND bodyState != 1",
    )
    suspend fun bodiesLater(ids: List<Long>, now: Long)

    /** Erst nach dem nächsten Abgleich wieder, ohne es als Versuch zu zählen. */
    @Query("UPDATE mail SET bodyState = 2, bodyRetryAt = :until WHERE id IN (:ids) AND bodyState != 1")
    suspend fun postponeBodies(ids: List<Long>, until: Long)

    @Query("UPDATE mail SET bodyState = 0 WHERE bodyState = 2 AND bodyRetryAt <= :now")
    suspend fun retryFailedBodies(now: Long)

    /** Alles, was sich nicht laden ließ, sofort noch einmal: Der Nutzer will es, oder der Server ist ein anderer. */
    @Transaction
    suspend fun retryEverything() {
        forgetBodyFailures()
        forgetFileFailures()
    }

    @Query("UPDATE mail SET bodyState = 0, bodyAttempts = 0 WHERE bodyState = 2")
    suspend fun forgetBodyFailures()

    @Query("UPDATE attachment SET attempts = 0, retryAt = 0 WHERE retryAt > 0")
    suspend fun forgetFileFailures()

    @Query("SELECT COUNT(*) FROM mail WHERE id IN (:ids) AND bodyState = 0")
    suspend fun stillMissing(ids: List<Long>): Int

    @Query("SELECT date FROM mail WHERE accountId = :accountId AND orphanedAt IS NULL ORDER BY date DESC LIMIT 1 OFFSET :offset")
    suspend fun dateOfNumber(accountId: String, offset: Int): Long?

    @Query("SELECT id FROM mail WHERE bodyState = 1 AND accountId = :accountId AND orphanedAt IS NULL ORDER BY date LIMIT 1")
    suspend fun oldestStored(accountId: String): Long?

    /** Texte vor [before], für einen kleineren Umfang. */
    @Query("SELECT id FROM mail WHERE bodyState = 1 AND accountId = :accountId AND date < :before ORDER BY date LIMIT :limit")
    suspend fun storedBefore(accountId: String, before: Long, limit: Int): List<Long>

    @Query("DELETE FROM mail_body WHERE mailId IN (:ids)")
    suspend fun deleteBodies(ids: List<Long>)

    @Query("DELETE FROM attachment WHERE mailId IN (:ids)")
    suspend fun deleteAttachments(ids: List<Long>)

    @Query("UPDATE mail SET bodyState = 0 WHERE id IN (:ids)")
    suspend fun bodiesRemoved(ids: List<Long>)

    @Query("UPDATE mail SET attachmentCount = :count, namesKnown = 1 WHERE id = :id AND (attachmentCount != :count OR namesKnown = 0)")
    suspend fun setAttachmentCount(id: Long, count: Int)

    @Query("SELECT * FROM attachment WHERE mailId = :mailId AND position = :position")
    suspend fun attachment(mailId: Long, position: Int): AttachmentEntity?

    @Query("UPDATE attachment SET storedPath = :path, attempts = 0, retryAt = 0 WHERE mailId = :mailId AND position = :position")
    suspend fun attachmentStored(mailId: Long, position: Int, path: String?)

    /** Wie [bodiesFailed]. */
    @Query(
        "UPDATE attachment SET attempts = attempts + 1, retryAt = :now + CASE WHEN attempts < 2 THEN 600000 ELSE 86400000 END " +
            "WHERE mailId = :mailId AND position = :position",
    )
    suspend fun attachmentFailed(mailId: Long, position: Int, now: Long)

    @Query("SELECT * FROM attachment WHERE mailId = :mailId ORDER BY position")
    suspend fun allAttachments(mailId: Long): List<AttachmentEntity>

    @Query("SELECT name FROM attachment WHERE mailId = :mailId AND inline = 0 ORDER BY position")
    suspend fun fileNames(mailId: Long): List<String>

    @Query("SELECT * FROM attachment WHERE mailId = :mailId AND contentId = :contentId ORDER BY storedPath IS NULL LIMIT 1")
    suspend fun inlineImage(mailId: Long, contentId: String): AttachmentEntity?

    @Query("SELECT DISTINCT mailId FROM attachment WHERE storedPath IS NOT NULL AND mailId IN (:mailIds)")
    suspend fun withFiles(mailIds: List<Long>): List<Long>
}

@Dao
interface SnoozedDao {
    @Query("SELECT s.* FROM snoozed s JOIN account a ON a.id = s.accountId WHERE a.disabled = 0 ORDER BY s.wakeAt, s.id")
    fun observeAll(): Flow<List<SnoozedEntity>>

    @Query("SELECT * FROM snoozed WHERE accountId = :accountId")
    suspend fun ofAccount(accountId: String): List<SnoozedEntity>

    @Query("SELECT * FROM snoozed WHERE id = :id")
    suspend fun byId(id: String): SnoozedEntity?

    @Upsert
    suspend fun upsert(snoozed: List<SnoozedEntity>)

    @Query("DELETE FROM snoozed WHERE id IN (:ids)")
    suspend fun delete(ids: List<String>)
}

data class ConversationMate(val source: Long, val mailId: Long)

/** Was im Ausgang liegt, auf einen Blick. */
data class OutboxCount(val count: Int, val oldest: Long?)

@Dao
abstract class OutboxDao {
    @Insert
    protected abstract suspend fun insert(action: OutboxEntity): Long

    @Insert
    protected abstract suspend fun insertTargets(targets: List<OutboxTargetEntity>)

    /** Aktion eintragen und sofort sichtbar machen. [targets] tragen noch keine outboxId. */
    @Transaction
    open suspend fun enqueue(action: OutboxEntity, targets: List<OutboxTargetEntity>): Long {
        val id = insert(action)
        // Eine Rücknahme bringt die Stellen der ursprünglichen Aktion mit.
        val numbered = targets.any { it.position != 0 }
        insertTargets(targets.mapIndexed { i, target -> target.copy(outboxId = id, position = if (numbered) target.position else i) })
        refreshOverlays(targets.map { it.mailId })
        return id
    }

    /**
     * Die nächste Aktion, die laufen darf: fällig, und keine frühere betrifft eine ihrer
     * Mails. So bleibt die Reihenfolge je Mail erhalten, ohne dass eine hängende Aktion
     * alle anderen aufhält. Erledigte und gescheiterte halten nichts auf. Aktionen an
     * Zurückgestelltem und ihre Rücknahmen nennen nicht immer Mails, sie warten deshalb aufeinander.
     */
    @Query(
        """
        SELECT * FROM outbox o
        WHERE o.state = 'waiting' AND o.notBefore <= :now AND (:accountId IS NULL OR o.accountId = :accountId)
          AND NOT EXISTS (
            SELECT 1 FROM outbox_target t
            JOIN outbox_target earlier ON earlier.mailId = t.mailId AND earlier.outboxId < t.outboxId
            JOIN outbox e ON e.id = earlier.outboxId AND e.state IN ('waiting', 'running')
            WHERE t.outboxId = o.id
          )
          AND (COALESCE(CASE WHEN json_valid(o.payload) THEN json_extract(o.payload, '$.ofKind') END, o.kind) NOT IN ('snooze', 'resnooze', 'wake', 'returned-done') OR o.kind = 'snooze' OR NOT EXISTS (
            SELECT 1 FROM outbox e WHERE e.accountId = o.accountId AND e.id < o.id AND e.state IN ('waiting', 'running')
              AND COALESCE(CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.ofKind') END, e.kind) IN ('snooze', 'resnooze', 'wake', 'returned-done')
          ))
        ORDER BY o.id LIMIT 1
        """,
    )
    abstract suspend fun nextReady(now: Long, accountId: String? = null): OutboxEntity?

    /** Wann die nächste Wartezeit endet. */
    @Query("SELECT MIN(notBefore) FROM outbox WHERE state = 'waiting' AND notBefore > :now AND accountId = :accountId")
    abstract suspend fun nextDue(now: Long, accountId: String): Long?

    @Query("SELECT DISTINCT accountId FROM outbox WHERE state IN ('waiting', 'running')")
    abstract suspend fun accountsWaiting(): List<String>

    @Query("SELECT * FROM outbox_target WHERE outboxId = :outboxId ORDER BY position, mailId")
    abstract suspend fun targets(outboxId: Long): List<OutboxTargetEntity>

    /** Unter welcher Adresse die jüngste offene Aktion eine Mail nennt. */
    @Query("SELECT t.* FROM outbox_target t WHERE t.mailId = :mailId ORDER BY t.outboxId DESC LIMIT 1")
    abstract suspend fun lastTarget(mailId: Long): OutboxTargetEntity?

    @Query("SELECT * FROM outbox WHERE id = :id")
    abstract suspend fun byId(id: Long): OutboxEntity?

    @Query("SELECT * FROM outbox WHERE operationId = :operationId")
    abstract suspend fun byOperation(operationId: String): OutboxEntity?

    @Query("SELECT * FROM outbox WHERE accountId = :accountId AND kind = 'job-undo'")
    abstract suspend fun undoOf(accountId: String): List<OutboxEntity>

    /** Ob die Rücknahme von [operationId] schon wartet. */
    @Query("SELECT EXISTS (SELECT 1 FROM outbox WHERE state = 'waiting' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.of') END = :operationId)")
    abstract suspend fun takenBack(operationId: String): Boolean

    @Query("SELECT * FROM outbox WHERE batch = :batch ORDER BY id")
    abstract suspend fun ofBatch(batch: String): List<OutboxEntity>

    @Query("UPDATE outbox SET state = :state, attempts = :attempts, error = :error, notBefore = :notBefore WHERE id = :id")
    protected abstract suspend fun writeState(id: Long, state: String, attempts: Int, error: String?, notBefore: Long)

    @Transaction
    open suspend fun setState(id: Long, state: String, attempts: Int = 0, error: String? = null, notBefore: Long = 0) {
        writeState(id, state, attempts, error, notBefore)
        if (state == OutboxState.FAILED) removeAsides(id)
        if (state == OutboxState.FAILED || state == OutboxState.WAITING) refreshOverlays(targets(id).map { it.mailId })
    }

    /** Was nur mit dieser Aktion Sinn hatte, entfällt für ihre Mails. */
    private suspend fun removeAsides(id: Long) {
        val failed = byId(id)?.takeIf { it.batch.isNotEmpty() } ?: return
        val mails = targets(id).mapTo(HashSet()) { it.mailId }
        for (action in ofBatch(failed.batch)) {
            if (action.id == id || action.state != OutboxState.WAITING || action.attempts > 0 || !ActionPayload.of(action.payload).aside) continue
            val affected = targets(action.id).map { it.mailId }.filter { it in mails }
            if (affected.isNotEmpty()) takeOut(action.id, affected)
        }
    }

    /** Sie geht jetzt raus. Ab hier kann der Server sie kennen. [old]: Nur, wenn sich an ihr seitdem nichts geändert hat. */
    @Query("UPDATE outbox SET state = 'running', attempts = attempts + 1, payload = :payload WHERE id = :id AND state = 'waiting' AND (:old IS NULL OR payload = :old)")
    abstract suspend fun begin(id: Long, payload: String, old: String? = null): Int

    /** Noch nicht, ohne dass es als Versuch zählt. */
    @Query("UPDATE outbox SET notBefore = :notBefore WHERE id = :id AND state = 'waiting'")
    abstract suspend fun hold(id: Long, notBefore: Long)

    /** Keine Antwort, oder „später noch einmal“. */
    @Query("UPDATE outbox SET state = 'waiting', error = :error, notBefore = :notBefore WHERE id = :id AND state = 'running'")
    abstract suspend fun postpone(id: Long, error: String?, notBefore: Long)

    /** Nur auf sie kam nichts Brauchbares. [payload] zählt mit. */
    @Query("UPDATE outbox SET payload = :payload, notBefore = :notBefore WHERE id = :id AND state = 'waiting'")
    abstract suspend fun setAside(id: Long, payload: String, notBefore: Long)

    @Query("UPDATE outbox SET payload = :payload WHERE id = :id")
    abstract suspend fun setPayload(id: Long, payload: String)

    /** Nach einem Abbruch mitten in der Übertragung: noch einmal, der Server erkennt die Kennung. */
    @Query("UPDATE outbox SET state = 'waiting' WHERE state = 'running' AND (:accountId IS NULL OR accountId = :accountId)")
    abstract suspend fun requeueInterrupted(accountId: String? = null)

    /** „Jetzt versuchen“. */
    @Query("UPDATE outbox SET notBefore = 0 WHERE state = 'waiting' AND notBefore > 0")
    abstract suspend fun retryNow()

    @Query("DELETE FROM outbox WHERE id = :id")
    protected abstract suspend fun deleteRow(id: Long)

    /** Zurückgenommen, oder ihr Ergebnis steht schon in den Mails. */
    @Transaction
    open suspend fun remove(id: Long) {
        val touched = targets(id)
        deleteRow(id)
        refreshOverlays(touched.map { it.mailId })
    }

    @Query("DELETE FROM outbox_target WHERE outboxId = :outboxId AND mailId IN (:mailIds)")
    protected abstract suspend fun deleteTargets(outboxId: Long, mailIds: List<Long>)

    @Query("UPDATE outbox_target SET position = :position WHERE outboxId = :outboxId AND mailId = :mailId")
    protected abstract suspend fun setPosition(outboxId: Long, mailId: Long, position: Int)

    /** Nimmt Mails aus einer Aktion, die noch nie unterwegs war. Ohne Mails ist sie hinfällig. */
    @Transaction
    open suspend fun takeOut(id: Long, mailIds: List<Long>) {
        for (part in mailIds.chunked(MANY)) deleteTargets(id, part)
        val left = targets(id)
        left.forEachIndexed { i, target -> if (target.position != i) setPosition(id, target.mailId, i) }
        if (left.isEmpty()) deleteRow(id)
        refreshOverlays(mailIds)
    }

    /** Diese Mails sind erledigt. Was danach noch an der Aktion hängt, ist gescheitert. */
    @Transaction
    open suspend fun fail(id: Long, done: List<Long>, error: String) {
        for (part in done.chunked(MANY)) deleteTargets(id, part)
        setState(id, OutboxState.FAILED, error = error)
        refreshOverlays(done)
    }

    /** Spätere Aktionen an dieser Mail nennen ihre neue Adresse. */
    @Query(
        "UPDATE outbox_target SET path = :path, uid = :uid, uidValidity = :uidValidity WHERE mailId = :mailId AND outboxId != :except " +
            "AND outboxId IN (SELECT id FROM outbox WHERE state = 'waiting')",
    )
    abstract suspend fun updateAddress(mailId: Long, except: Long, path: String, uid: String, uidValidity: String?)

    /** Wo genau diese Aktion die Mail nennt. */
    @Query("UPDATE outbox_target SET path = :path, uid = :uid, uidValidity = :uidValidity WHERE outboxId = :outboxId AND mailId = :mailId")
    abstract suspend fun setAddress(outboxId: Long, mailId: Long, path: String, uid: String?, uidValidity: String?)

    @Query("SELECT COUNT(DISTINCT CASE WHEN batch = '' THEN operationId ELSE batch END) AS count, MIN(createdAt) AS oldest FROM outbox WHERE state != 'accepted'")
    abstract fun observeWaiting(): Flow<OutboxCount>

    @Query("SELECT COUNT(DISTINCT CASE WHEN batch = '' THEN operationId ELSE batch END) FROM outbox WHERE state = 'failed'")
    abstract fun observeFailed(): Flow<Int>

    @Query("SELECT * FROM outbox WHERE state != 'accepted' ORDER BY id")
    abstract fun observeOpen(): Flow<List<OutboxEntity>>

    @Query("SELECT t.* FROM outbox_target t JOIN outbox o ON o.id = t.outboxId WHERE o.kind IN (:kinds) AND o.state != 'accepted' ORDER BY t.outboxId, t.position")
    abstract fun observeTargets(kinds: List<String>): Flow<List<OutboxTargetEntity>>

    /** Die erste Mail und wie viele es sind, je Aktion. */
    @Query(
        "SELECT t.outboxId, COUNT(*) AS count, (SELECT m.subject FROM outbox_target f JOIN mail m ON m.id = f.mailId WHERE f.outboxId = t.outboxId ORDER BY f.position LIMIT 1) AS subject, " +
            "(SELECT COALESCE(NULLIF(m.fromName, ''), m.fromAddress) FROM outbox_target f JOIN mail m ON m.id = f.mailId WHERE f.outboxId = t.outboxId ORDER BY f.position LIMIT 1) AS sender " +
            "FROM outbox_target t GROUP BY t.outboxId",
    )
    abstract fun observeSummaries(): Flow<List<OutboxSummary>>

    @Query("SELECT EXISTS (SELECT 1 FROM outbox_target WHERE mailId = :mailId)")
    abstract suspend fun concerns(mailId: Long): Boolean

    @Query("UPDATE OR IGNORE outbox_target SET mailId = :toMailId WHERE mailId = :fromMailId")
    protected abstract suspend fun rewriteTargets(fromMailId: Long, toMailId: Long)

    @Transaction
    open suspend fun moveTargets(fromMailId: Long, toMailId: Long) {
        if (!concerns(fromMailId)) return
        rewriteTargets(fromMailId, toMailId)
        refreshOverlays(listOf(fromMailId, toMailId))
    }

    // Überlagerung

    /** Nach einem Abgleich: Ein Zielordner kann inzwischen gelöscht sein. */
    @Transaction
    open suspend fun refreshOverlays() {
        for (id in withoutFolder()) setState(id, OutboxState.FAILED, error = OutboxError.FOLDER_GONE)
    }

    /** Nur was noch nie unterwegs war. Sonst weiß es der Server besser. */
    @Query(
        "SELECT id FROM outbox WHERE state = 'waiting' AND attempts = 0 AND id IN " +
            "(SELECT outboxId FROM outbox_target WHERE toFolderId IS NOT NULL AND toFolderId NOT IN (SELECT id FROM folder))",
    )
    protected abstract suspend fun withoutFolder(): List<Long>

    @Query("SELECT id FROM folder WHERE id IN (:ids)")
    protected abstract suspend fun existing(ids: List<Long>): List<Long>

    @Query("SELECT t.* FROM outbox_target t JOIN outbox o ON o.id = t.outboxId WHERE t.mailId IN (:mailIds) AND o.state != 'failed' ORDER BY o.id")
    protected abstract suspend fun openTargets(mailIds: List<Long>): List<OutboxTargetEntity>

    @Query("DELETE FROM overlay WHERE mailId IN (:mailIds)")
    protected abstract suspend fun deleteOverlays(mailIds: List<Long>)

    @Insert
    protected abstract suspend fun insertOverlays(overlays: List<OverlayEntity>)

    @Insert
    protected abstract suspend fun insertOverlayPlaces(places: List<OverlayPlaceEntity>)

    /** Offene Aktionen der Reihe nach anwenden und ablegen, was der Nutzer statt des Serverstands sieht. */
    protected suspend fun refreshOverlays(mailIds: List<Long>) {
        for (part in mailIds.distinct().chunked(MANY)) {
            deleteOverlays(part)
            val open = openTargets(part).groupBy { it.mailId }
            if (open.isEmpty()) continue
            val places = open.mapValues { (_, targets) -> placesAfter(targets) }
            insertOverlays(
                open.map { (mailId, targets) ->
                    OverlayEntity(
                        mailId, targets.mapNotNull { it.seen }.lastOrNull(), targets.mapNotNull { it.flagged }.lastOrNull(), targets.mapNotNull { it.returned }.lastOrNull(),
                        moved = places.getValue(mailId).first,
                    )
                },
            )
            // Ein Ordner aus einer älteren Aktion kann inzwischen gelöscht sein.
            val known = existing(places.values.flatMap { it.second.keys }.distinct()).toSet()
            insertOverlayPlaces(places.flatMap { (mailId, entry) -> entry.second.filterKeys { it in known }.map { (folder, shown) -> OverlayPlaceEntity(folder, mailId, shown) } })
        }
    }

    /** Ob nur noch die genannten Ordner zählen, und welche es sind. */
    private fun placesAfter(targets: List<OutboxTargetEntity>): Pair<Boolean, Map<Long, Boolean>> {
        var moved = false
        val places = HashMap<Long, Boolean>()
        for (target in targets) {
            val everywhere = target.restores || target.vanishes || (target.toFolderId != null && target.fromFolderId == null && !target.stays)
            if (everywhere) {
                moved = true
                places.clear()
                if (target.restores) MailBefore.of(target.before).folders.forEach { places[it] = true }
            } else if (target.fromFolderId != null) {
                places[target.fromFolderId] = false
            }
            if (target.toFolderId != null && !target.restores) places[target.toFolderId] = true
        }
        return moved to places
    }

    protected companion object {
        /** So viele Mails auf einmal in einer Abfrage. */
        const val MANY = 500
    }
}

data class OutboxSummary(val outboxId: Long, val count: Int, val subject: String?, val sender: String?)
