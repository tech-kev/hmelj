package com.hmelj.app.data.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Update
import androidx.room.Upsert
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

    @Query("SELECT * FROM account_sync")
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

    @Query("SELECT json FROM server_document WHERE `key` = :key")
    fun observeDocument(key: String): Flow<String?>
}

@Dao
interface FolderDao {
    @Query("SELECT * FROM folder ORDER BY accountId, sortRank, path")
    fun observeAll(): Flow<List<FolderEntity>>

    @Query("SELECT * FROM folder WHERE accountId = :accountId")
    suspend fun ofAccount(accountId: String): List<FolderEntity>

    @Insert
    suspend fun insert(folder: FolderEntity): Long

    @Update
    suspend fun update(folder: FolderEntity)

    @Query("UPDATE folder SET fetchRows = 0 WHERE accountId = :accountId AND path IN (:paths)")
    suspend fun rowsFetched(accountId: String, paths: List<String>)

    @Query("DELETE FROM folder WHERE id = :id")
    suspend fun delete(id: Long)
}

/** Eine Mail so, wie der Abgleich sie wiedererkennt. */
data class KnownMail(val id: Long, val bodyState: Int, val orphanedAt: Long?, val size: Long)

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

    @Query("SELECT id, bodyState, orphanedAt, size FROM mail WHERE accountId = :accountId AND messageId = :messageId ORDER BY id")
    suspend fun byMessageId(accountId: String, messageId: String): List<KnownMail>

    @Query("DELETE FROM mail WHERE id = :id")
    suspend fun delete(id: Long)

    /** Mit offenen Aktionen bleibt eine Mail, sonst ginge die Aktion mit ihr verloren. */
    @Query("SELECT id FROM mail WHERE orphanedAt < :before AND id NOT IN (SELECT mailId FROM outbox_target)")
    suspend fun orphansBefore(before: Long): List<Long>

    @Query("UPDATE mail SET orphanedAt = :at WHERE id = :id")
    suspend fun setOrphaned(id: Long, at: Long?)

    @Query("UPDATE mail SET bodyState = :state WHERE id = :id")
    suspend fun setBodyState(id: Long, state: Int)

    // Adressen

    @Upsert
    suspend fun upsertAddress(address: MailAddressEntity)

    @Query("SELECT * FROM mail_address WHERE folderId = :folderId AND uid = :uid")
    suspend fun addressByUid(folderId: Long, uid: String): MailAddressEntity?

    @Query("SELECT * FROM mail_address WHERE mailId = :mailId")
    suspend fun addressesOf(mailId: Long): List<MailAddressEntity>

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

    /** Der Server weiß die Labels gerade nicht: Die bekannten gelten weiter. */
    @Query("UPDATE mail_address SET confirmed = 1 WHERE mailId = :mailId AND uid IS NULL AND confirmed = 0")
    suspend fun confirmLabels(mailId: Long)

    @Query(
        "DELETE FROM mail_address WHERE mailId = :mailId AND uid IS NULL AND NOT EXISTS (SELECT 1 FROM mail_address a " +
            "JOIN folder f ON f.id = a.folderId WHERE a.mailId = :mailId AND a.uid IS NOT NULL AND f.role = 'all')",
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

    /** Der Text ließ sich nicht laden. Bis zum nächsten Durchgang ist die Mail übersprungen. */
    @Query("UPDATE mail SET bodyState = 2, bodyAttempts = bodyAttempts + 1 WHERE id IN (:ids)")
    suspend fun bodiesFailed(ids: List<Long>)

    @Query("UPDATE mail SET bodyState = 0 WHERE bodyState = 2 AND bodyAttempts < :maxAttempts")
    suspend fun retryFailedBodies(maxAttempts: Int)

    @Query("SELECT COUNT(*) FROM mail WHERE id IN (:ids) AND bodyState = 0")
    suspend fun stillMissing(ids: List<Long>): Int

    @Query("SELECT date FROM mail WHERE accountId = :accountId AND orphanedAt IS NULL ORDER BY date DESC LIMIT 1 OFFSET :offset")
    suspend fun dateOfNumber(accountId: String, offset: Int): Long?

    /** Texte vor [before], für einen kleineren Umfang. */
    @Query("SELECT id FROM mail WHERE bodyState = 1 AND accountId = :accountId AND date < :before ORDER BY date LIMIT :limit")
    suspend fun storedBefore(accountId: String, before: Long, limit: Int): List<Long>

    @Query("DELETE FROM mail_body WHERE mailId IN (:ids)")
    suspend fun deleteBodies(ids: List<Long>)

    @Query("DELETE FROM attachment WHERE mailId IN (:ids)")
    suspend fun deleteAttachments(ids: List<Long>)

    @Query("UPDATE mail SET bodyState = 0 WHERE id IN (:ids)")
    suspend fun bodiesRemoved(ids: List<Long>)

    @Query("UPDATE mail SET attachmentCount = :count WHERE id = :id AND attachmentCount != :count")
    suspend fun setAttachmentCount(id: Long, count: Int)

    @Query("SELECT * FROM attachment WHERE mailId = :mailId AND position = :position")
    suspend fun attachment(mailId: Long, position: Int): AttachmentEntity?

    @Query("UPDATE attachment SET storedPath = :path, attempts = 0 WHERE mailId = :mailId AND position = :position")
    suspend fun attachmentStored(mailId: Long, position: Int, path: String?)

    @Query("UPDATE attachment SET attempts = attempts + 1 WHERE mailId = :mailId AND position = :position")
    suspend fun attachmentFailed(mailId: Long, position: Int)

    @Query("SELECT * FROM attachment WHERE mailId = :mailId AND contentId = :contentId AND storedPath IS NOT NULL LIMIT 1")
    suspend fun inlineImage(mailId: Long, contentId: String): AttachmentEntity?

    @Query("SELECT DISTINCT mailId FROM attachment WHERE storedPath IS NOT NULL AND mailId IN (:mailIds)")
    suspend fun withFiles(mailIds: List<Long>): List<Long>
}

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
        insertTargets(targets.map { it.copy(outboxId = id) })
        targets.forEach { refreshOverlay(it.mailId) }
        return id
    }

    /**
     * Die nächste Aktion, die laufen darf: fällig, und keine frühere betrifft eine ihrer
     * Mails. So bleibt die Reihenfolge je Mail erhalten, ohne dass eine hängende Aktion
     * alle anderen aufhält. Erledigte und gescheiterte halten nichts auf.
     */
    @Query(
        """
        SELECT * FROM outbox o
        WHERE o.state = 'waiting' AND o.notBefore <= :now
          AND NOT EXISTS (
            SELECT 1 FROM outbox_target t
            JOIN outbox_target earlier ON earlier.mailId = t.mailId AND earlier.outboxId < t.outboxId
            JOIN outbox e ON e.id = earlier.outboxId AND e.state IN ('waiting', 'running')
            WHERE t.outboxId = o.id
          )
        ORDER BY o.id LIMIT 1
        """,
    )
    abstract suspend fun nextReady(now: Long): OutboxEntity?

    @Query("SELECT * FROM outbox_target WHERE outboxId = :outboxId")
    abstract suspend fun targets(outboxId: Long): List<OutboxTargetEntity>

    @Query("UPDATE outbox SET state = :state, attempts = :attempts, error = :error, notBefore = :notBefore WHERE id = :id")
    protected abstract suspend fun writeState(id: Long, state: String, attempts: Int, error: String?, notBefore: Long)

    @Transaction
    open suspend fun setState(id: Long, state: String, attempts: Int = 0, error: String? = null, notBefore: Long = 0) {
        writeState(id, state, attempts, error, notBefore)
        targets(id).forEach { refreshOverlay(it.mailId) }
    }

    /** Nach einem Abbruch mitten in der Übertragung: noch einmal, der Server erkennt die Kennung. */
    @Query("UPDATE outbox SET state = 'waiting' WHERE state = 'running'")
    abstract suspend fun requeueInterrupted()

    @Query("DELETE FROM outbox WHERE id = :id")
    protected abstract suspend fun deleteRow(id: Long)

    /** Zurückgenommen, oder der Abgleich hat das Ergebnis gebracht. */
    @Transaction
    open suspend fun remove(id: Long) {
        val touched = targets(id)
        deleteRow(id)
        touched.forEach { refreshOverlay(it.mailId) }
    }

    @Query("SELECT COUNT(*) FROM outbox WHERE state != 'accepted'")
    abstract fun observeCount(): Flow<Int>

    @Query("SELECT outboxId FROM outbox_target WHERE mailId = :mailId")
    protected abstract suspend fun actionsOf(mailId: Long): List<Long>

    @Query("UPDATE OR IGNORE outbox_target SET mailId = :toMailId WHERE mailId = :fromMailId")
    protected abstract suspend fun rewriteTargets(fromMailId: Long, toMailId: Long)

    @Transaction
    open suspend fun moveTargets(fromMailId: Long, toMailId: Long) {
        if (actionsOf(fromMailId).isEmpty()) return
        rewriteTargets(fromMailId, toMailId)
        refreshOverlay(fromMailId)
        refreshOverlay(toMailId)
    }

    // Überlagerung

    @Query("SELECT mailId FROM overlay")
    protected abstract suspend fun overlaidMails(): List<Long>

    /** Nach einem Abgleich: Die Mails können inzwischen woanders liegen. */
    @Transaction
    open suspend fun refreshOverlays() = overlaidMails().forEach { refreshOverlay(it) }

    @Query("SELECT t.* FROM outbox_target t JOIN outbox o ON o.id = t.outboxId WHERE t.mailId = :mailId AND o.state != 'failed' ORDER BY o.id")
    protected abstract suspend fun openTargets(mailId: Long): List<OutboxTargetEntity>

    @Query("SELECT folderId FROM mail_address WHERE mailId = :mailId")
    protected abstract suspend fun foldersOf(mailId: Long): List<Long>

    @Query("DELETE FROM overlay WHERE mailId = :mailId")
    protected abstract suspend fun deleteOverlay(mailId: Long)

    @Insert
    protected abstract suspend fun insertOverlay(overlay: OverlayEntity)

    @Insert
    protected abstract suspend fun insertOverlayPlaces(places: List<OverlayPlaceEntity>)

    /** Offene Aktionen der Reihe nach auf den Serverstand anwenden und den Unterschied ablegen. */
    protected suspend fun refreshOverlay(mailId: Long) {
        deleteOverlay(mailId)
        val open = openTargets(mailId)
        if (open.isEmpty()) return
        val places = foldersOf(mailId).associateWithTo(HashMap()) { true }
        for (target in open) {
            if (target.fromFolderId != null) places[target.fromFolderId] = false
            else if (target.toFolderId != null) places.keys.toList().forEach { places[it] = false }
            if (target.toFolderId != null) places[target.toFolderId] = true
        }
        insertOverlay(OverlayEntity(mailId, open.mapNotNull { it.seen }.lastOrNull(), open.mapNotNull { it.flagged }.lastOrNull()))
        insertOverlayPlaces(places.map { (folderId, shown) -> OverlayPlaceEntity(folderId, mailId, shown) })
    }
}
