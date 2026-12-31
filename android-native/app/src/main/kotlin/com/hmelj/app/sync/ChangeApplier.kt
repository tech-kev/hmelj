package com.hmelj.app.sync

import androidx.room.immediateTransaction
import androidx.room.useWriterConnection
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.AccountSyncEntity
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.MailAddressEntity
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.threadKeyOf

/** Eine Listenzeile, wie der Server sie liefert, mit ihrer Adresse. */
data class RemoteMail(
    val folderPath: String,
    val uid: String,
    val messageId: String?,
    val threadId: String?,
    val subject: String,
    val fromName: String,
    val fromAddress: String,
    /** JSON-Liste aus name und address. */
    val recipients: String,
    val date: Long,
    val size: Long = 0,
    val seen: Boolean = false,
    val flagged: Boolean = false,
    val answered: Boolean = false,
    val forwarded: Boolean = false,
    val draft: Boolean = false,
    val attachmentNames: List<String> = emptyList(),
    val attachmentCount: Int = attachmentNames.size,
    val preview: String = "",
)

data class RemovedMail(val folderPath: String, val uid: String)

/** Ein Schwung Änderungen eines Kontos. */
data class ChangeBatch(
    /** Ordner mit neuer Nummerierung: Pfad und die neue UIDVALIDITY. */
    val renumbered: Map<String, String> = emptyMap(),
    val removed: List<RemovedMail> = emptyList(),
    val mails: List<RemoteMail> = emptyList(),
    val epoch: String? = null,
    val cursor: Long? = null,
)

/**
 * Trägt Änderungen des Servers ein und erkennt dabei Mails wieder, die nur ihre Adresse
 * gewechselt haben. Ihr Text, ihre Anhänge und wartende Aktionen bleiben so erhalten.
 *
 * Wiedererkannt wird über die Message-ID. Bei Gmail ist sie im ganzen Konto dieselbe Mail
 * unter mehreren Labels. Sonst zählt sie nur für Mails, die gerade in keinem Ordner mehr
 * liegen: Eine Kopie in „Gesendet“ ist dort eine eigene Mail mit eigenen Markierungen.
 *
 * Der Stand (cursor) wird in derselben Transaktion geschrieben wie die Änderungen. Bricht
 * die App mittendrin ab, fehlt beides und kommt beim nächsten Mal noch einmal.
 */
class ChangeApplier(private val db: HmeljDatabase) {

    suspend fun apply(accountId: String, batch: ChangeBatch, now: Long) {
        db.useWriterConnection { connection ->
            connection.immediateTransaction {
                val account = db.accounts().byId(accountId) ?: return@immediateTransaction
                val folders = db.folders().ofAccount(accountId).associateBy { it.path }.toMutableMap()

                for ((path, uidValidity) in batch.renumbered) {
                    val folder = folders[path] ?: continue
                    for (address in db.mails().addressesIn(folder.id)) release(account, address, now)
                    folders[path] = folder.copy(uidValidity = uidValidity, complete = false).also { db.folders().update(it) }
                }
                for (gone in batch.removed) {
                    val folder = folders[gone.folderPath] ?: continue
                    db.mails().addressByUid(folder.id, gone.uid)?.let { release(account, it, now) }
                }
                for (remote in batch.mails) {
                    val folder = folders[remote.folderPath] ?: continue
                    val mailId = upsert(account, folder, remote) { id, names ->
                        SearchIndex.removeHead(this, id)
                        SearchIndex.putHead(
                            this, id, remote.subject, "${remote.fromName} ${remote.fromAddress}", remote.recipients, names,
                        )
                    }
                    db.mails().upsertAddress(
                        MailAddressEntity(folder.id, mailId, remote.uid, folder.uidValidity, remote.date, threadKey(account, remote)),
                    )
                }
                if (batch.cursor != null) {
                    db.accounts().upsertSync(AccountSyncEntity(accountId, batch.epoch, batch.cursor, now, null))
                }
            }
        }
    }

    /** Mails löschen, die seit [before] in keinem Ordner mehr aufgetaucht sind. */
    suspend fun deleteOrphans(before: Long) {
        db.useWriterConnection { connection ->
            connection.immediateTransaction {
                for (id in db.mails().orphansBefore(before)) {
                    SearchIndex.removeHead(this, id)
                    SearchIndex.removeText(this, id)
                    db.mails().delete(id)
                }
            }
        }
    }

    private suspend fun upsert(
        account: AccountEntity, folder: FolderEntity, remote: RemoteMail, index: suspend (Long, String) -> Unit,
    ): Long {
        val mails = db.mails()
        val known = mails.addressByUid(folder.id, remote.uid)?.mailId ?: recognise(account, remote)
        val names = remote.attachmentNames.joinToString(" ")
        if (known == null) {
            val id = mails.insert(remote.toEntity(account))
            index(id, names)
            return id
        }
        val old = requireNotNull(mails.byId(known))
        val new = remote.toEntity(account).copy(
            id = old.id,
            bodyState = old.bodyState,
            snoozedUntil = old.snoozedUntil,
            returnedAt = old.returnedAt,
            preview = remote.preview.ifEmpty { old.preview },
            attachmentCount = maxOf(remote.attachmentCount, old.attachmentCount),
        )
        // Unverändertes nicht schreiben: Jede Änderung lässt die Liste neu lesen.
        if (new != old) mails.update(new)
        // Dieselbe Mail unter mehreren Labels muss überall gleich alt sein, sonst steht sie zweimal in der Liste.
        if (new.date != old.date || new.threadKey != old.threadKey) mails.updateAddresses(old.id, new.date, new.threadKey)
        if (new.subject != old.subject || new.recipients != old.recipients) index(old.id, names)
        return old.id
    }

    private suspend fun recognise(account: AccountEntity, remote: RemoteMail): Long? {
        val messageId = remote.messageId ?: return null
        val candidates = db.mails().byMessageId(account.id, messageId)
        if (account.kind == AccountKind.GMAIL) return candidates.firstOrNull()?.id
        return candidates.filter { it.orphanedAt != null }.maxByOrNull { it.bodyState == BodyState.STORED }?.id
    }

    /** Eine Mail liegt nicht mehr an dieser Adresse. */
    private suspend fun release(account: AccountEntity, address: MailAddressEntity, now: Long) {
        val mails = db.mails()
        mails.deleteAddress(address.folderId, address.mailId)
        if (mails.addressesOf(address.mailId).isNotEmpty()) return
        val old = mails.byId(address.mailId) ?: return
        mails.setOrphaned(old.id, now)

        // Der Server kann den neuen Ort vor dem alten gemeldet haben. Dann gibt es die Mail
        // schon ein zweites Mal, nur ohne Text: Die alte übernimmt deren Platz.
        val messageId = old.messageId ?: return
        if (old.bodyState != BodyState.STORED || account.kind == AccountKind.GMAIL) return
        val twin = mails.byMessageId(account.id, messageId)
            .firstOrNull { it.id != old.id && it.orphanedAt == null && it.bodyState != BodyState.STORED } ?: return
        val twinMail = requireNotNull(mails.byId(twin.id))
        val places = mails.addressesOf(twin.id)
        db.outbox().moveTargets(twin.id, old.id)
        db.useWriterConnection { SearchIndex.removeHead(it, twin.id) }
        mails.delete(twin.id)
        mails.update(twinMail.copy(id = old.id, bodyState = old.bodyState, preview = twinMail.preview.ifEmpty { old.preview }, orphanedAt = null))
        for (place in places) mails.upsertAddress(place.copy(mailId = old.id))
    }

    private fun threadKey(account: AccountEntity, remote: RemoteMail) =
        // Ohne Kennung ist jede Mail ihre eigene Unterhaltung.
        threadKeyOf(account.id, remote.threadId ?: remote.messageId ?: "${remote.folderPath}\u0000${remote.uid}")

    private fun RemoteMail.toEntity(account: AccountEntity) = MailEntity(
        accountId = account.id,
        messageId = messageId,
        threadKey = threadKey(account, this),
        subject = subject,
        fromName = fromName,
        fromAddress = fromAddress,
        recipients = recipients,
        date = date,
        size = size,
        seen = seen,
        flagged = flagged,
        answered = answered,
        forwarded = forwarded,
        draft = draft,
        attachmentCount = attachmentCount,
        preview = preview,
    )
}
