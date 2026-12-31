package com.hmelj.app.data.mail

import androidx.paging.InvalidatingPagingSourceFactory
import androidx.paging.Pager
import androidx.paging.PagingConfig
import androidx.paging.PagingData
import androidx.room.immediateTransaction
import androidx.room.useReaderConnection
import androidx.room.useWriterConnection
import androidx.sqlite.SQLiteStatement
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.BodyCodec
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ListKey
import com.hmelj.app.data.db.MailBodyEntity
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.db.MailListQuery
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.SqlQuery
import com.hmelj.app.ui.mail.InlineImage
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking

/** Der einzige Weg der Oberfläche zu den Mails. Er kennt nur die Datenbank, nie das Netz. */
class MailRepository(private val db: HmeljDatabase) {

    fun list(spec: MailListSpec): Flow<PagingData<MailRow>> {
        if (spec.folders.isEmpty()) return flowOf(PagingData.empty())
        return channelFlow {
            val factory = InvalidatingPagingSourceFactory { MailPagingSource { key, size, newer -> page(spec, key, size, newer) } }
            launch {
                // Beim Abgleich ändern sich Mails im Sekundentakt. Die Liste folgt höchstens
                // zweimal pro Sekunde, die erste Änderung zeigt sie sofort.
                db.invalidationTracker.createFlow("mail", "mail_address", "overlay", "overlay_place", emitInitialState = false).conflate().collect {
                    factory.invalidate()
                    delay(REFRESH_PAUSE_MS)
                }
            }
            Pager(PAGING, pagingSourceFactory = factory).flow.collect { send(it) }
        }
    }

    /** „Wieder da“ in den gezeigten Ordnern. */
    fun returned(spec: MailListSpec): Flow<List<MailRow>> {
        if (spec.folders.isEmpty()) return flowOf(emptyList())
        return db.invalidationTracker.createFlow("mail", "mail_address", "overlay", "overlay_place").conflate()
            .map { query(MailListQuery.returned(spec)) { it.toRow(returned = true) } }
            .distinctUntilChanged()
            .flowOn(Dispatchers.IO)
    }

    suspend fun page(spec: MailListSpec, key: ListKey?, limit: Int, newer: Boolean): List<MailRow> {
        val query = if (newer) MailListQuery.newer(spec, requireNotNull(key), limit) else MailListQuery.older(spec, key, limit)
        return query(query) { it.toRow() }
    }

    suspend fun search(input: String, accountId: String?, limit: Int, from: ListKey? = null): List<MailRow> {
        val terms = SearchIndex.terms(input)
        if (terms.isEmpty()) return emptyList()
        return query(MailListQuery.search(terms, accountId, limit, from)) { it.toRow() }
    }

    fun mail(id: Long): Flow<MailEntity?> = db.mails().observe(id)

    /** Der Text einer Mail, null solange er nicht auf dem Handy ist. */
    fun body(id: Long): Flow<String?> = db.mails().observeBody(id)
        .map { stored -> stored?.let { BodyCodec.unpack(it.html) } }
        .flowOn(Dispatchers.IO)

    fun attachments(id: Long): Flow<List<AttachmentEntity>> = db.mails().observeAttachments(id)

    /** Ein eingebettetes Bild der Mail. Ruft die Webansicht auf ihrem eigenen Thread, nie die Oberfläche. */
    fun inlineImage(mailId: Long, contentId: String): InlineImage? {
        val file = runBlocking { db.mails().inlineImage(mailId, contentId) } ?: return null
        val stored = File(file.storedPath ?: return null)
        return if (stored.exists()) InlineImage(file.mimeType, stored::inputStream) else null
    }

    /** Text und Anhangliste einer Mail ablegen und durchsuchbar machen. */
    suspend fun storeBody(
        mailId: Long, html: String, plainText: String, attachments: List<AttachmentEntity>, now: Long, details: String = "{}", blockedRemote: Int = 0,
    ) {
        val packed = BodyCodec.pack(html)
        db.useWriterConnection { connection ->
            connection.immediateTransaction {
                val mails = db.mails()
                // Gelöscht, oder ein anderer Durchgang war schneller.
                if (mails.byId(mailId)?.bodyState.let { it == null || it == BodyState.STORED }) return@immediateTransaction
                mails.upsertBody(MailBodyEntity(mailId, packed, details, blockedRemote, now))
                mails.upsertAttachments(attachments)
                mails.setBodyState(mailId, BodyState.STORED)
                // Die Zeile weiß nur, ob es Anhänge gibt.
                if (attachments.any { !it.inline }) mails.setAttachmentCount(mailId, attachments.count { !it.inline })
                SearchIndex.removeText(this, mailId)
                SearchIndex.putText(this, mailId, plainText)
            }
        }
    }

    /** Texte und Anhänge vor [before] vom Handy nehmen. Die Mails bleiben in den Listen, am Server ändert sich nichts. */
    suspend fun removeBodies(accountId: String, before: Long) {
        while (true) {
            val ids = db.mails().storedBefore(accountId, before, 200)
            if (ids.isEmpty()) return
            db.useWriterConnection { connection ->
                connection.immediateTransaction {
                    db.mails().deleteBodies(ids)
                    db.mails().deleteAttachments(ids)
                    db.mails().bodiesRemoved(ids)
                    ids.forEach { SearchIndex.removeText(this, it) }
                }
            }
        }
    }

    private suspend fun <T> query(query: SqlQuery, read: (SQLiteStatement) -> T): List<T> =
        db.useReaderConnection { connection ->
            connection.usePrepared(query.sql) { statement ->
                query.args.forEachIndexed { i, arg ->
                    when (arg) {
                        is Long -> statement.bindLong(i + 1, arg)
                        is Int -> statement.bindLong(i + 1, arg.toLong())
                        else -> statement.bindText(i + 1, arg as String)
                    }
                }
                buildList { while (statement.step()) add(read(statement)) }
            }
        }

    private fun SQLiteStatement.toRow(returned: Boolean = false) = MailRow(
        id = getLong(0),
        accountId = getText(1),
        fromName = getText(2),
        fromAddress = getText(3),
        subject = getText(4),
        preview = getText(5),
        date = getLong(6),
        seen = getLong(7) != 0L,
        flagged = getLong(8) != 0L,
        draft = getLong(9) != 0L,
        attachmentCount = getLong(10).toInt(),
        recipients = getText(11),
        threadCount = getLong(12).toInt(),
        returnedAt = if (returned) getLong(13) else null,
    )

    private companion object {
        const val REFRESH_PAUSE_MS = 500L

        // Ohne Platzhalter: Die Gesamtzahl zu zählen, hieße bei jeder Änderung den ganzen Ordner lesen.
        val PAGING = PagingConfig(pageSize = 60, prefetchDistance = 60, initialLoadSize = 60, enablePlaceholders = false, maxSize = 600)
    }
}
