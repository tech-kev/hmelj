package com.hmelj.app.data.db

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Update
import kotlinx.coroutines.flow.Flow

/** Was der Editor ändert. Alles andere am Entwurf gehört dem Sendeweg, der gleichzeitig daran arbeitet. */
data class DraftContent(
    val id: Long,
    val accountId: String,
    val identityId: String?,
    val fromAddress: String?,
    val fromName: String?,
    val recipientsTo: String,
    val recipientsCc: String,
    val recipientsBcc: String,
    val subject: String,
    val bodyHtml: String,
    val bodyStyle: String?,
    val signatureHtml: String?,
    val signatureId: String?,
    val quoteHtml: String?,
    val quoteAbove: Boolean,
    val priority: String,
    val requestReceipt: Boolean,
    val followUpDays: Int?,
    val updatedAt: Long,
)

/** Was die Ansicht „Entwurf“ an einer Mail braucht, und wo die Fassung am Server liegt. */
data class DraftPlace(val id: Long, val sourceMailId: Long?, val serverAccountId: String?, val serverFolder: String?, val serverUid: String?)

@Dao
abstract class DraftDao {
    @Insert
    abstract suspend fun insert(draft: DraftEntity): Long

    @Query("SELECT * FROM draft WHERE id = :id")
    abstract suspend fun byId(id: Long): DraftEntity?

    @Query("SELECT * FROM draft WHERE id = :id")
    abstract fun observe(id: Long): Flow<DraftEntity?>

    @Update(entity = DraftEntity::class)
    abstract suspend fun saveContent(content: DraftContent): Int

    /**
     * Sichert, was im Editor steht, in jedem Fall: Ist die Zeile wider Erwarten weg, entsteht sie neu,
     * und ein verworfener Entwurf, an dem jemand weiterschreibt, ist nicht mehr verworfen.
     * @param files die Anhänge, die der Editor noch kennt
     */
    @Transaction
    open suspend fun keep(content: DraftContent, lost: DraftEntity, files: List<DraftAttachmentEntity>) {
        if (saveContent(content) == 0) insert(lost, files)
        else undiscard(content.id)
        saveContent(content)
    }

    /** Unter welcher Kennung ein Entwurf des Servers schon auf dem Handy liegt. */
    @Query("SELECT * FROM draft WHERE serverDraftId = :serverDraftId ORDER BY id DESC LIMIT 1")
    abstract suspend fun byServerId(serverDraftId: String): DraftEntity?

    @Query("SELECT * FROM draft WHERE serverAccountId = :accountId AND serverFolder = :folder AND serverUid = :uid LIMIT 1")
    abstract suspend fun byPlace(accountId: String, folder: String, uid: String): DraftEntity?

    /** Begonnene, wo der Nutzer wirklich etwas geschrieben hat, das Neueste zuerst. */
    @Query("SELECT * FROM draft WHERE state = 'editing' AND (serverUid IS NOT NULL OR savedAt IS NULL OR updatedAt > savedAt) ORDER BY updatedAt DESC")
    abstract fun observeWritten(): Flow<List<DraftEntity>>

    /** Fassungen, die auf dem Handy liegen. Ihre Zeilen vom Server braucht die Entwurfsliste nicht noch einmal. */
    @Query("SELECT id, sourceMailId, serverAccountId, serverFolder, serverUid FROM draft")
    abstract fun observePlaces(): Flow<List<DraftPlace>>

    /** Alles, was hinaus soll oder gescheitert ist. */
    @Query("SELECT * FROM draft WHERE state NOT IN ('editing', 'discarded') ORDER BY queuedAt, id")
    abstract fun observeSending(): Flow<List<DraftEntity>>

    @Query("SELECT * FROM draft WHERE state NOT IN ('editing', 'discarded') ORDER BY queuedAt, id")
    abstract suspend fun sending(): List<DraftEntity>

    /** Mails im Postausgang, auf die der Server noch wartet. */
    @Query("SELECT COUNT(*) AS count, MIN(queuedAt) AS oldest FROM draft WHERE state IN ('waiting', 'running', 'recalling', 'repeating')")
    abstract fun observeWaiting(): Flow<OutboxCount>

    @Query("SELECT * FROM draft ORDER BY id")
    abstract suspend fun all(): List<DraftEntity>

    /** Was mit dem Abmelden verloren ginge. Auch was gerade zurückkommt: Ohne die App ginge es doch noch hinaus. */
    @Query(
        "SELECT (SELECT COUNT(*) FROM recall WHERE stage = 'asked' AND draftId IS NULL) + (SELECT COUNT(*) FROM draft WHERE state IN ('waiting', 'running', 'recalling') OR (state IN ('editing', 'failed') AND sendId IS NULL AND (savedAt IS NULL OR updatedAt > savedAt)))",
    )
    abstract suspend fun onlyHere(): Int

    /** Nach einem Abbruch mitten im Versuch. Der Server erkennt `sendKey` wieder. */
    @Query("UPDATE draft SET state = 'waiting' WHERE state = 'running'")
    abstract suspend fun requeueInterrupted()

    @Transaction
    open suspend fun retryNow() {
        retryDrafts()
        retryRecalls()
    }

    @Query("UPDATE draft SET notBefore = 0 WHERE notBefore > 0 AND state != 'discarded'")
    protected abstract suspend fun retryDrafts()

    @Query("UPDATE recall SET notBefore = 0 WHERE notBefore > 0")
    protected abstract suspend fun retryRecalls()

    /**
     * Mit dieser Mail geht es gerade nicht weiter, die anderen warten nicht mit. Hat der Nutzer
     * inzwischen etwas anderes mit ihr getan, gilt das. [attempts] zählt der Aufrufer, [error] steht in der Liste.
     */
    @Query(
        "UPDATE draft SET notBefore = :notBefore, attempts = MAX(attempts, :attempts), state = CASE state WHEN 'running' THEN 'waiting' ELSE state END, " +
            "error = CASE state WHEN 'unclear' THEN error WHEN 'accepted' THEN COALESCE(:error, error) ELSE :error END, " +
            "errorText = CASE state WHEN 'unclear' THEN errorText WHEN 'accepted' THEN COALESCE(:text, errorText) ELSE :text END " +
            "WHERE id = :id AND (state = :state OR (state = 'running' AND :state = 'waiting'))",
    )
    abstract suspend fun rest(id: Long, state: String, notBefore: Long, attempts: Int, error: String?, text: String?)

    /** Das Nächste, das erst nach [after] an der Reihe ist. Was früher dran war und noch dasteht, kann gerade nicht weiter. */
    @Query(
        "SELECT MIN(notBefore) FROM (SELECT notBefore FROM draft WHERE state IN ('waiting', 'accepted', 'recalling', 'repeating', 'unclear', 'discarded', 'editing') " +
            "UNION ALL SELECT notBefore FROM recall WHERE stage IN ('asked', 'kept')) WHERE notBefore > :after",
    )
    abstract suspend fun nextDue(after: Long): Long?

    // Senden

    /** Aus dem Schreiben heraus, oder weil der Nutzer es nach einem Fehler noch einmal will. Zweimal getippt sendet nicht zweimal. */
    @Query(
        "UPDATE draft SET state = 'waiting', sendKey = :key, sendAt = :sendAt, queuedAt = :now, attempts = 0, notBefore = 0, handed = 0, error = NULL, errorText = NULL, " +
            "sendId = NULL, resend = :resend, discard = 0 WHERE id = :id AND (state IN ('editing', 'failed') OR (state = 'unclear' AND sendId IS NULL))",
    )
    abstract suspend fun queue(id: Long, key: String, sendAt: Long?, now: Long, resend: String? = null): Int

    /** Ab hier kann die Mail beim Server ankommen. */
    @Query("UPDATE draft SET state = 'running', attempts = attempts + 1, handed = 1 WHERE id = :id AND state = 'waiting'")
    abstract suspend fun begin(id: Long): Int

    /** Wer sie inzwischen zurücknimmt, wartet nicht mit. */
    @Query(
        "UPDATE draft SET notBefore = CASE state WHEN 'recalling' THEN 0 ELSE :notBefore END, state = CASE state WHEN 'running' THEN 'waiting' ELSE state END, handed = :handed, error = :error, errorText = :text " +
            "WHERE id = :id AND state IN ('running', 'waiting', 'recalling')",
    )
    abstract suspend fun postpone(id: Long, notBefore: Long, handed: Boolean, error: String? = null, text: String? = null)

    /** Der Server hat sie. Die Fassung unter den Entwürfen hat er dabei weggeräumt. Ist sie inzwischen zurückgenommen, ist sie sofort wieder an der Reihe. */
    @Query(
        "UPDATE draft SET state = CASE state WHEN 'running' THEN 'accepted' WHEN 'waiting' THEN 'accepted' WHEN 'repeating' THEN 'accepted' WHEN 'unclear' THEN 'accepted' ELSE state END, " +
            "sendId = :sendId, sendAt = CASE WHEN :scheduled THEN :sendAt ELSE NULL END, notBefore = CASE state WHEN 'recalling' THEN 0 ELSE :notBefore END, error = :error, errorText = NULL, handed = 1, attempts = :checks, " +
            "serverAccountId = NULL, serverFolder = NULL, serverUid = NULL, serverUidv = NULL, uploadMark = NULL WHERE id = :id",
    )
    abstract suspend fun accepted(id: Long, sendId: String?, scheduled: Boolean, sendAt: Long?, notBefore: Long, error: String?, checks: Int)

    @Query("UPDATE draft SET state = :state, error = :error, errorText = :text, notBefore = :notBefore, resend = :resend, sendId = :sendId WHERE id = :id")
    abstract suspend fun setState(id: Long, state: String, error: String? = null, text: String? = null, notBefore: Long = 0, resend: String? = null, sendId: String? = null)

    /** Der Server hat geantwortet, nur fertig ist es noch nicht. Was vorher störte, ist vorbei. */
    @Query(
        "UPDATE draft SET notBefore = :notBefore, attempts = attempts + 1, errorText = CASE WHEN error IN ('trouble', 'no-answer', 'phone-full', 'phone') THEN NULL ELSE errorText END, " +
            "error = CASE WHEN error IN ('trouble', 'no-answer', 'phone-full', 'phone') THEN NULL ELSE error END WHERE id = :id",
    )
    abstract suspend fun checkAgain(id: Long, notBefore: Long)

    /** Gespeichert hat der Server sie nach dem Scheitern unter den Entwürfen. */
    @Query("UPDATE draft SET serverAccountId = :accountId, serverFolder = :folder, serverUid = :uid, serverUidv = NULL, savedAt = updatedAt WHERE id = :id")
    abstract suspend fun keptInDrafts(id: Long, accountId: String, folder: String, uid: String)

    /** Noch nie unterwegs gewesen: gleich wieder zum Bearbeiten. */
    @Query("UPDATE draft SET state = 'editing', sendAt = NULL, error = NULL, errorText = NULL, notBefore = 0 WHERE id = :id AND state = 'waiting' AND handed = 0")
    abstract suspend fun takeBack(id: Long): Int

    /** Gescheitert und beim Server nicht mehr in der Warteschlange: Er weiß nichts mehr davon oder hat sie zurückgelegt. */
    @Query(
        "UPDATE draft SET state = 'editing', sendKey = :key, sendAt = NULL, queuedAt = NULL, attempts = 0, notBefore = 0, handed = 0, error = NULL, errorText = NULL, " +
            "updatedAt = MAX(updatedAt + 1, :now) WHERE id = :id AND state = 'failed' AND sendId IS NULL",
    )
    abstract suspend fun takeBackFailed(id: Long, key: String, now: Long): Int

    /** Solange der Server sie nicht hat, ändert sich die Zeit nur hier. */
    @Query("UPDATE draft SET sendAt = :sendAt WHERE id = :id AND state = 'waiting' AND handed = 0")
    abstract suspend fun changeTime(id: Long, sendAt: Long?): Int

    /** Der Server hat die neue Zeit schon. */
    @Query("UPDATE draft SET state = 'accepted', sendAt = :sendAt, notBefore = 0, attempts = 0, error = NULL, errorText = NULL WHERE id = :id AND state IN ('accepted', 'failed', 'unclear')")
    abstract suspend fun newTime(id: Long, sendAt: Long?)

    @Query("UPDATE draft SET state = 'recalling', discard = :discard, notBefore = 0, attempts = 0 WHERE id = :id AND state IN ('waiting', 'running', 'accepted', 'unclear', 'failed')")
    abstract suspend fun recall(id: Long, discard: Boolean): Int

    @Query("UPDATE draft SET state = 'repeating', handed = 0, notBefore = 0, attempts = 0 WHERE id = :id AND state IN ('unclear', 'failed') AND sendId IS NOT NULL")
    abstract suspend fun repeat(id: Long): Int

    @Query("UPDATE draft SET handed = :handed WHERE id = :id")
    abstract suspend fun setHanded(id: Long, handed: Boolean)

    /** Wieder ein gewöhnlicher Entwurf. Der alte Schlüssel ist verbraucht. */
    @Query(
        "UPDATE draft SET state = 'editing', sendKey = :key, sendAt = NULL, queuedAt = NULL, attempts = 0, notBefore = 0, handed = 0, error = NULL, errorText = NULL, sendId = NULL, resend = NULL, " +
            "discard = 0, updatedAt = MAX(updatedAt + 1, :now) WHERE id = :id",
    )
    abstract suspend fun editAgain(id: Long, key: String, now: Long)

    /** Nur noch an die, bei denen sie nicht ankam. Das ist eine neue Mail, die alte ist verschickt. */
    @Query(
        "UPDATE draft SET state = 'editing', serverDraftId = :serverDraftId, sendKey = :key, recipientsTo = :to, recipientsCc = '', recipientsBcc = '', sendAt = NULL, queuedAt = NULL, attempts = 0, " +
            "notBefore = 0, handed = 0, error = NULL, errorText = NULL, sendId = NULL, resend = NULL, savedAt = NULL, updatedAt = MAX(updatedAt + 1, :now) WHERE id = :id AND state = 'partly'",
    )
    abstract suspend fun onlyFor(id: Long, to: String, serverDraftId: String, key: String, now: Long): Int

    // Zurückholen

    @Insert
    abstract suspend fun putRecall(recall: RecallEntity)

    @Query("SELECT * FROM recall ORDER BY createdAt, `key`")
    abstract suspend fun recalls(): List<RecallEntity>

    @Query("SELECT * FROM recall ORDER BY createdAt, `key`")
    abstract fun observeRecalls(): Flow<List<RecallEntity>>

    @Query("SELECT * FROM recall WHERE draftId = :draftId AND stage = 'asked'")
    abstract suspend fun recallOf(draftId: Long): RecallEntity?

    @Query("SELECT * FROM recall WHERE serverId = :serverId AND draftId IS NULL AND stage = 'asked'")
    abstract suspend fun recallFor(serverId: String): RecallEntity?

    @Query("UPDATE recall SET asked = 1, attempts = attempts + 1 WHERE `key` = :key")
    abstract suspend fun recallAsked(key: String)

    @Query("UPDATE recall SET notBefore = :notBefore, attempts = attempts + 1, error = NULL, errorText = NULL WHERE `key` = :key")
    abstract suspend fun recallLater(key: String, notBefore: Long)

    /** Wie [rest]. */
    @Query("UPDATE recall SET notBefore = :notBefore, attempts = MAX(attempts, :attempts), error = :error, errorText = :text WHERE `key` = :key")
    abstract suspend fun recallRest(key: String, notBefore: Long, attempts: Int, error: String?, text: String?)

    @Query("UPDATE recall SET stage = :stage, notBefore = 0, attempts = 0, error = NULL, errorText = NULL WHERE `key` = :key")
    abstract suspend fun recallStage(key: String, stage: String)

    @Query("DELETE FROM recall WHERE `key` = :key")
    abstract suspend fun recallDone(key: String)

    @Query("DELETE FROM recall")
    abstract suspend fun deleteRecalls()

    /** Entweder liegt die Mail ganz auf dem Handy und der Server darf sie vergessen, oder beides nicht. */
    @Transaction
    open suspend fun insertRecalled(draft: DraftEntity, attachments: List<DraftAttachmentEntity>, key: String): Long {
        val id = insert(draft, attachments)
        recallStage(key, RecallStage.KEPT)
        return id
    }

    /** Die eigene Mail wartet beim Server nicht mehr. [maybeSent]: Vielleicht ging sie trotzdem hinaus. */
    @Transaction
    open suspend fun recalled(draft: DraftEntity, key: String?, sendKey: String, discardKey: String, now: Long, maybeSent: Boolean) {
        editAgain(draft.id, sendKey, now)
        if (draft.discard) discard(draft.id, now, discardKey) else if (maybeSent) setState(draft.id, DraftState.FAILED, DraftError.MAYBE_SENT)
        if (key != null) recallStage(key, RecallStage.KEPT)
    }

    // Die Fassung am Server

    @Query("UPDATE draft SET uploadMark = :mark WHERE id = :id AND state = 'editing'")
    abstract suspend fun beginUpload(id: Long, mark: String): Int

    /** [savedAt] ist der Stand, der hochgeladen wurde. Ist inzwischen weitergeschrieben worden, bleibt der Entwurf ungesichert. */
    @Query(
        "UPDATE draft SET serverAccountId = :accountId, serverFolder = :folder, serverUid = :uid, serverUidv = :uidv, savedAt = :savedAt, uploadMark = NULL, notBefore = 0, attempts = 0, " +
            "error = NULL, errorText = NULL WHERE id = :id",
    )
    abstract suspend fun uploaded(id: Long, accountId: String, folder: String, uid: String, uidv: String?, savedAt: Long)

    @Query("UPDATE draft SET serverAccountId = NULL, serverFolder = NULL, serverUid = NULL, serverUidv = NULL, uploadMark = NULL, savedAt = NULL WHERE id = :id")
    abstract suspend fun forgetUpload(id: Long)

    /** Diese Fassung hat die App selbst abgelegt, nur die Antwort kam nicht an. */
    @Query("UPDATE draft SET serverAccountId = :accountId, serverFolder = :folder, serverUid = :uid, serverUidv = NULL, uploadMark = NULL WHERE id = :id")
    abstract suspend fun adopt(id: Long, accountId: String, folder: String, uid: String)

    /** Es ging gar nichts hinaus. */
    @Query("UPDATE draft SET uploadMark = NULL WHERE id = :id")
    abstract suspend fun forgetMark(id: Long)

    /** [reason]: warum der Server ihn nicht annahm, für die Liste. */
    @Query("UPDATE draft SET notBefore = :notBefore, attempts = attempts + 1, error = :error, errorText = :reason WHERE id = :id AND state IN ('editing', 'discarded')")
    abstract suspend fun uploadLater(id: Long, notBefore: Long, error: String? = null, reason: String? = null)

    /** Erst nach [until] wirklich, so lange lässt es sich zurückholen. */
    @Query("UPDATE draft SET state = 'discarded', notBefore = :until, sendKey = :key, attempts = 0 WHERE id = :id AND state IN ('editing', 'failed')")
    abstract suspend fun discard(id: Long, until: Long, key: String): Int

    @Query("UPDATE draft SET state = 'editing', notBefore = 0 WHERE id = :id AND state = 'discarded'")
    abstract suspend fun undiscard(id: Long): Int

    @Query("DELETE FROM draft WHERE id = :id")
    abstract suspend fun delete(id: Long)

    @Query("DELETE FROM draft")
    abstract suspend fun deleteAll()

    // Anhänge

    @Query("SELECT * FROM draft_attachment WHERE draftId = :draftId ORDER BY position")
    abstract suspend fun attachments(draftId: Long): List<DraftAttachmentEntity>

    @Query("SELECT * FROM draft_attachment WHERE draftId = :draftId ORDER BY position")
    abstract fun observeAttachments(draftId: Long): Flow<List<DraftAttachmentEntity>>

    @Query("SELECT draftId, COUNT(*) AS count FROM draft_attachment WHERE contentId IS NULL GROUP BY draftId")
    abstract fun observeAttachmentCounts(): Flow<List<AttachmentCount>>

    @Query("SELECT storedPath FROM draft_attachment WHERE storedPath IS NOT NULL")
    abstract suspend fun storedPaths(): List<String>

    /** Ab jetzt eine eigene Kopie statt eines Verweises. */
    @Query("UPDATE draft_attachment SET storedPath = :path, size = :size, sourceMailId = NULL, sourcePosition = NULL, sourceRef = NULL, fromDraft = 0 WHERE draftId = :draftId AND position = :position")
    abstract suspend fun ownCopy(draftId: Long, position: Int, path: String, size: Long)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    abstract suspend fun putAttachment(attachment: DraftAttachmentEntity)

    @Query("SELECT COALESCE(MAX(position) + 1, 0) FROM draft_attachment WHERE draftId = :draftId")
    protected abstract suspend fun nextPosition(draftId: Long): Int

    @Query("UPDATE draft SET updatedAt = MAX(updatedAt + 1, :now) WHERE id = :id")
    abstract suspend fun touch(id: Long, now: Long)

    /** Falsch, wenn es den Entwurf inzwischen nicht mehr gibt. */
    @Transaction
    open suspend fun addAttachment(attachment: DraftAttachmentEntity, now: Long): Boolean {
        if (!exists(attachment.draftId)) return false
        val position = nextPosition(attachment.draftId)
        putAttachment(attachment.copy(position = position))
        needAtLeastAll(attachment.draftId)
        touch(attachment.draftId, now)
        return true
    }

    /** Fehlte schon einer, füllt der neue dessen Platz. */
    @Query("UPDATE draft SET fileCount = MAX(fileCount, (SELECT COUNT(*) FROM draft_attachment WHERE draftId = :id)) WHERE id = :id")
    protected abstract suspend fun needAtLeastAll(id: Long)

    @Query("UPDATE draft SET fileCount = MAX(0, fileCount - :count) WHERE id = :id")
    protected abstract suspend fun needFewer(id: Long, count: Int)

    @Query("SELECT EXISTS(SELECT 1 FROM draft WHERE id = :id)")
    protected abstract suspend fun exists(id: Long): Boolean

    /** Nach der Zustimmung: nur noch, was der Editor auch bearbeiten kann. */
    @Query("UPDATE draft SET bodyHtml = :html, updatedAt = MAX(updatedAt + 1, :now) WHERE id = :id AND state = 'editing'")
    abstract suspend fun simplify(id: Long, html: String, now: Long)

    @Query("DELETE FROM draft_attachment WHERE draftId = :draftId AND position = :position")
    protected abstract suspend fun deleteAttachment(draftId: Long, position: Int): Int

    @Transaction
    open suspend fun removeAttachment(draftId: Long, position: Int, now: Long) {
        needFewer(draftId, deleteAttachment(draftId, position))
        touch(draftId, now)
    }

    /** Der Nutzer weiß, dass [gone] fehlen. [without]: Er will ohne sie senden, sonst hängt er sie neu an. */
    @Transaction
    open suspend fun dropMissing(draftId: Long, gone: List<Int>, without: Boolean, now: Long) {
        for (position in gone) deleteAttachment(draftId, position)
        if (without) needFewer(draftId, Int.MAX_VALUE)
        needAtLeastAll(draftId)
        touch(draftId, now)
    }

    @Transaction
    open suspend fun insert(draft: DraftEntity, attachments: List<DraftAttachmentEntity>): Long {
        val id = insert(draft.copy(fileCount = maxOf(draft.fileCount, attachments.size)))
        attachments.forEachIndexed { i, file -> putAttachment(file.copy(draftId = id, position = i)) }
        return id
    }
}

data class AttachmentCount(val draftId: Long, val count: Int)
