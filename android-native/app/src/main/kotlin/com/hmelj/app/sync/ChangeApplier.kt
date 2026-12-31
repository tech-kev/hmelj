package com.hmelj.app.sync

import androidx.room.immediateTransaction
import androidx.room.useWriterConnection
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.AccountSyncEntity
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.KnownMail
import com.hmelj.app.data.db.MailAddressEntity
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.db.MailFlags
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.threadKeyOf

/** Eine Zeile des Servers mit ihrer Adresse. Sie ist immer vollständig und ersetzt die alte. */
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
    val subjectOriginal: String? = null,
    val size: Long = 0,
    val seen: Boolean = false,
    val flagged: Boolean = false,
    val answered: Boolean = false,
    val forwarded: Boolean = false,
    val draft: Boolean = false,
    /** Zum Löschen vorgemerkt. Wie im Web unsichtbar, auch wenn die Mail am Server noch liegt. */
    val deleted: Boolean = false,
    val attachmentNames: List<String> = emptyList(),
    val attachmentCount: Int = attachmentNames.size,
    val preview: String = "",
)

data class RemovedMail(val folderPath: String, val uid: String)

data class RenamedFolder(val from: String, val to: String)

/** Eine Seite von `GET /api/changes` oder `POST /api/changes/rows`. */
data class ChangeBatch(
    val renamed: List<RenamedFolder> = emptyList(),
    /** Neu nummerierte oder geleerte Ordner. */
    val reset: List<String> = emptyList(),
    val removed: List<RemovedMail> = emptyList(),
    val mails: List<RemoteMail> = emptyList(),
    /** Neue und geänderte Ordner, erkannt am Pfad. */
    val folders: List<FolderEntity> = emptyList(),
    val foldersGone: List<String> = emptyList(),
    /** Stand nach dieser Seite. Null beim ersten Bezug: Dort gilt der Stand erst am Ende. */
    val cursor: String? = null,
    /** Falsch, wenn der Server seine Ordner selbst noch nicht kennt. Dann verschwindet keiner. */
    val ready: Boolean = true,
)

/**
 * Trägt ein, was der Server meldet, und erkennt dabei Mails wieder, die nur ihre Adresse
 * gewechselt haben. Ihr Text, ihre Anhänge und wartende Aktionen bleiben so erhalten.
 *
 * Wiedererkannt wird über Message-ID und Größe. Bei Gmail ist das im ganzen Konto dieselbe
 * Mail unter mehreren Labels. Sonst zählt sie nur für Mails, deren Platz weg oder im selben
 * Ordner unsicher ist: Eine Kopie in „Gesendet“ ist eine eigene Mail mit eigenen Markierungen.
 *
 * Jede Seite wird samt Stand in einer Transaktion geschrieben. Bricht die App mittendrin ab,
 * fehlt beides und kommt noch einmal. Zweimal angewendet ändert sie nichts.
 */
class ChangeApplier(private val db: HmeljDatabase) {

    suspend fun apply(accountId: String, batch: ChangeBatch, now: Long) = transaction {
        val account = db.accounts().byId(accountId) ?: return@transaction
        val folders = db.folders().ofAccount(accountId).associateByTo(HashMap()) { it.path }

        // Die Reihenfolge gehört zum Vertrag mit dem Server.
        for ((from, to) in batch.renamed) {
            val folder = folders.remove(from) ?: continue
            folders[to]?.let { drop(account, it, now) }
            folders[to] = folder.copy(path = to).also { db.folders().update(it) }
            db.mails().unconfirm(folder.id)
        }
        for (path in batch.reset) folders[path]?.let { db.mails().unconfirm(it.id) }
        for (gone in batch.removed) {
            val folder = folders[gone.folderPath] ?: continue
            db.mails().addressByUid(folder.id, gone.uid)?.let { release(account, it, now) }
        }
        // Zeilen können ihrem Ordner vorausgehen, deshalb neue Ordner zuerst anlegen.
        for (folder in batch.folders) {
            val old = folders[folder.path]
            // Beim ersten Bezug (ohne Stand) werden ohnehin alle Ordner geholt.
            val fetch = old?.fetchRows ?: (batch.cursor != null && folder.rows == FolderRows.COMPLETE)
            folders[folder.path] = put(account, folder.copy(fetchRows = fetch), old)
        }
        for (remote in batch.mails) folders[remote.folderPath]?.let { put(account, it, remote, now) }
        if (batch.ready) for (path in batch.foldersGone) folders.remove(path)?.let { drop(account, it, now) }

        if (batch.cursor != null) {
            val old = db.accounts().sync(accountId) ?: AccountSyncEntity(accountId)
            db.accounts().upsertSync(old.copy(cursor = batch.cursor, syncedAt = now, error = null))
        }
        db.outbox().refreshOverlays()
    }

    /** Vor einem ganzen Vergleich: Alles bleibt sichtbar, muss aber neu bestätigt werden. */
    suspend fun beginFull(accountId: String) = db.mails().unconfirmAll(accountId)

    /** Nach der letzten Seite: Was der Server nicht bestätigt hat, gibt es nicht mehr. [pending] liest er noch ein. */
    suspend fun removeUnconfirmed(accountId: String, pending: List<String>, now: Long) = transaction {
        val account = db.accounts().byId(accountId) ?: return@transaction
        for (address in db.mails().unconfirmed(accountId, pending)) release(account, address, now)
        db.outbox().refreshOverlays()
    }

    /** Mails samt Text löschen, die seit [before] in keinem Ordner mehr aufgetaucht sind. */
    suspend fun deleteOrphans(before: Long) = transaction {
        for (id in db.mails().orphansBefore(before)) delete(id)
    }

    private suspend fun transaction(block: suspend () -> Unit) =
        db.useWriterConnection { connection -> connection.immediateTransaction { block() } }

    private suspend fun put(account: AccountEntity, new: FolderEntity, old: FolderEntity?): FolderEntity {
        if (old == null) return new.copy(id = 0, accountId = account.id).let { it.copy(id = db.folders().insert(it)) }
        val folder = new.copy(id = old.id, accountId = account.id)
        if (folder != old) db.folders().update(folder)
        return folder
    }

    private suspend fun drop(account: AccountEntity, folder: FolderEntity, now: Long) {
        for (address in db.mails().addressesIn(folder.id)) release(account, address, now)
        db.folders().delete(folder.id)
    }

    private suspend fun put(account: AccountEntity, folder: FolderEntity, raw: RemoteMail, now: Long) {
        val mails = db.mails()
        val remote = raw.copy(messageId = raw.messageId?.trim()?.removeSurrounding("<", ">")?.ifEmpty { null })
        var place = mails.addressByUid(folder.id, remote.uid)
        var old = place?.let { mails.byId(it.mailId) }
        if (place != null && old != null && (remote.deleted || (old.messageId != remote.messageId && old.messageId != null && remote.messageId != null))) {
            // Nach einer Neunummerierung gehört die Nummer einer anderen Mail.
            release(account, place, now)
            place = null
            old = null
        }
        if (remote.deleted) return
        if (old == null) {
            old = recognise(account, folder, remote)?.let { mails.byId(it.id) }
            // Dieselbe Mail unter neuer Nummer im selben Ordner.
            place = old?.let { known -> mails.addressesOf(known.id).firstOrNull { it.folderId == folder.id } }
        }

        val new = remote.toEntity(account)
        val flags = new.flags()
        val mailId = if (old == null) {
            mails.insert(new).also { indexHead(it, remote) }
        } else {
            // Bei Gmail melden mehrere Ordner dieselbe Mail. Neuer ist, wo sich etwas geändert hat.
            val news = place?.let { it.flags != flags } ?: (old.orphanedAt != null)
            val merged = new.copy(
                id = old.id,
                bodyState = old.bodyState,
                snoozedUntil = old.snoozedUntil,
                returnedAt = old.returnedAt,
                preview = remote.preview.ifEmpty { old.preview },
                attachmentCount = maxOf(remote.attachmentCount, old.attachmentCount),
                seen = if (news) new.seen else old.seen,
                flagged = if (news) new.flagged else old.flagged,
                answered = if (news) new.answered else old.answered,
                forwarded = if (news) new.forwarded else old.forwarded,
                draft = if (news) new.draft else old.draft,
            )
            // Unverändertes nicht schreiben: Jede Änderung lässt die Liste neu lesen.
            if (merged != old) mails.update(merged)
            // Dieselbe Mail unter mehreren Labels muss überall gleich alt sein, sonst steht sie zweimal in der Liste.
            if (merged.date != old.date || merged.threadKey != old.threadKey) mails.updateAddresses(old.id, merged.date, merged.threadKey)
            if (merged.subject != old.subject || merged.recipients != old.recipients || merged.attachmentCount != old.attachmentCount) indexHead(old.id, remote)
            old.id
        }
        val address = MailAddressEntity(folder.id, mailId, remote.uid, confirmed = true, flags, new.date, new.threadKey)
        if (address != place) mails.upsertAddress(address)
    }

    private suspend fun indexHead(mailId: Long, remote: RemoteMail) = db.useWriterConnection {
        SearchIndex.removeHead(it, mailId)
        SearchIndex.putHead(
            it, mailId, listOfNotNull(remote.subject, remote.subjectOriginal).joinToString(" "), "${remote.fromName} ${remote.fromAddress}",
            remote.recipients, remote.attachmentNames.joinToString(" "),
        )
    }

    private suspend fun recognise(account: AccountEntity, folder: FolderEntity, remote: RemoteMail): KnownMail? {
        val messageId = remote.messageId ?: return null
        return db.mails().byMessageId(account.id, messageId).filter { known ->
            if (known.size != remote.size) return@filter false
            val here = db.mails().addressesOf(known.id).firstOrNull { it.folderId == folder.id }
            when {
                // Eine Label-Zuordnung ohne Nummer oder ein unsicherer Platz wird übernommen, ein sicherer nie.
                here != null -> here.uid == null || !here.confirmed
                else -> account.kind == AccountKind.GMAIL || known.orphanedAt != null
            }
        }.maxByOrNull { it.bodyState == BodyState.STORED }
    }

    /** Eine Mail liegt nicht mehr an dieser Adresse. Ihr Text bleibt eine Weile, siehe [deleteOrphans]. */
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
            .firstOrNull { it.id != old.id && it.orphanedAt == null && it.bodyState != BodyState.STORED && it.size == old.size } ?: return
        val twinMail = requireNotNull(mails.byId(twin.id))
        val places = mails.addressesOf(twin.id)
        db.outbox().moveTargets(twin.id, old.id)
        delete(twin.id)
        mails.update(twinMail.copy(id = old.id, bodyState = old.bodyState, preview = twinMail.preview.ifEmpty { old.preview }, orphanedAt = null))
        for (place in places) mails.upsertAddress(place.copy(mailId = old.id))
    }

    private suspend fun delete(mailId: Long) {
        db.useWriterConnection {
            SearchIndex.removeHead(it, mailId)
            SearchIndex.removeText(it, mailId)
        }
        db.mails().delete(mailId)
    }

    private fun MailEntity.flags() = (if (seen) MailFlags.SEEN else 0) or (if (flagged) MailFlags.FLAGGED else 0) or
        (if (answered) MailFlags.ANSWERED else 0) or (if (forwarded) MailFlags.FORWARDED else 0) or (if (draft) MailFlags.DRAFT else 0)

    private fun RemoteMail.toEntity(account: AccountEntity) = MailEntity(
        accountId = account.id,
        messageId = messageId,
        // Ohne Kennung ist jede Mail ihre eigene Unterhaltung.
        threadKey = threadKeyOf(account.id, threadId ?: messageId ?: "$folderPath\u0000$uid"),
        subject = subject,
        subjectOriginal = subjectOriginal,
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
