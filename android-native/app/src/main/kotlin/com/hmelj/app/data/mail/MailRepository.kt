package com.hmelj.app.data.mail

import androidx.paging.InvalidatingPagingSourceFactory
import androidx.paging.Pager
import androidx.paging.PagingConfig
import androidx.paging.PagingData
import androidx.room.immediateTransaction
import androidx.room.useReaderConnection
import androidx.room.useWriterConnection
import androidx.sqlite.SQLiteStatement
import com.hmelj.app.sync.namesOf
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.BodyCodec
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.ListKey
import com.hmelj.app.data.db.MailBodyEntity
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.db.MailListQuery
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.MailPlace
import com.hmelj.app.data.db.SearchIndex
import com.hmelj.app.data.db.SearchSpec
import com.hmelj.app.data.db.SqlQuery
import com.hmelj.app.data.db.withDatabaseErrors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Der einzige Weg der Oberfläche zu den Mails. Er kennt nur die Datenbank, nie das Netz. */
class MailRepository(private val db: HmeljDatabase) {
    private val hurried = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    /** Der Nutzer hat gerade etwas getan: Die Listen zeigen es ohne Pause. */
    fun hurry() {
        hurried.tryEmit(Unit)
    }

    /** Alle Ordner der gezeigten Konten. Ihre Zahlen berücksichtigen schon, was noch im Ausgang wartet. */
    fun folders(): Flow<List<FolderEntity>> = combine(db.folders().observeAll(), db.folders().observePending()) { folders, pending ->
        if (pending.isEmpty()) return@combine folders
        val changes = pending.associateBy { it.folderId }
        folders.map { folder ->
            val change = changes[folder.id] ?: return@map folder
            folder.copy(unread = (folder.unread + change.unread).coerceAtLeast(0), total = (folder.total + change.total).coerceAtLeast(0))
        }
    }.distinctUntilChanged()

    fun list(spec: MailListSpec): Flow<PagingData<MailRow>> =
        if (spec.folders.isEmpty()) flowOf(PagingData.empty()) else paged(REFRESH_PAUSE_MS) { key, size, newer -> page(spec, key, size, newer) }

    /** Alle Treffer, neueste zuerst. */
    fun search(spec: SearchSpec): Flow<PagingData<MailRow>> =
        if (spec.isEmpty) flowOf(PagingData.empty()) else paged(SEARCH_PAUSE_MS) { key, size, newer ->
            // Was der Nutzer davon erfährt, sagt die Zahl der Treffer.
            withDatabaseErrors({ emptyList() }) { searchPage(spec, key, size, newer) }
        }

    suspend fun searchPage(spec: SearchSpec, key: ListKey?, limit: Int, newer: Boolean = false): List<MailRow> =
        query(MailListQuery.search(spec, limit, key, newer)) { it.toRow() }

    suspend fun searchCount(spec: SearchSpec, limit: Int): Int = query(MailListQuery.searchCount(spec, limit)) { it.getLong(0).toInt() }.first()

    /** Diese Mails als Zeilen, ohne die, die [spec] selbst schon findet. Sie folgen jeder Änderung. */
    fun besides(spec: SearchSpec, ids: List<Long>): Flow<List<MailRow>> {
        if (ids.isEmpty()) return flowOf(emptyList())
        return db.invalidationTracker.createFlow("mail", "mail_address", "overlay", "overlay_place").conflate().map {
            val own = if (spec.isEmpty) emptySet() else query(MailListQuery.searchAmong(spec, ids)) { it.getLong(0) }.toSet()
            (ids - own).let { rest -> if (rest.isEmpty()) emptyList() else query(MailListQuery.rows(rest)) { it.toRow() } }
        }.distinctUntilChanged().flowOn(Dispatchers.IO)
    }

    /** Die Zahl der Treffer, immer wieder neu, mit Pausen dazwischen. */
    fun countOf(specs: List<SearchSpec>, limit: Int): Flow<List<Int>> = db.invalidationTracker.createFlow("mail", "overlay", "overlay_place").conflate()
        .transform {
            emit(specs.map { searchCount(it, limit) })
            delay(SEARCH_PAUSE_MS)
        }.distinctUntilChanged().flowOn(Dispatchers.IO)

    private fun paged(pause: Long, load: suspend (key: ListKey?, size: Int, newer: Boolean) -> List<MailRow>): Flow<PagingData<MailRow>> {
        return channelFlow {
            val factory = InvalidatingPagingSourceFactory { MailPagingSource(load) }
            launch {
                // Beim Abgleich ändern sich Mails im Sekundentakt. Die Liste folgt nur
                // mit Pausen, die erste Änderung zeigt sie sofort.
                db.invalidationTracker.createFlow("mail", "mail_address", "overlay", "overlay_place", emitInitialState = false).conflate().collect {
                    factory.invalidate()
                    withTimeoutOrNull(pause) { hurried.first() }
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

    /** Die Zeile, die in dieser Ansicht unter [mailId] steht, auch wenn die Mail selbst schon weg ist. */
    suspend fun following(mailId: Long, spec: MailListSpec): Long? {
        val mail = db.mails().byId(mailId) ?: return null
        return page(spec, ListKey(mail.date, mail.id), 1, newer = false).firstOrNull()?.id
    }

    /** Die Mails der Unterhaltung von [mailId], älteste zuerst. Ohne [threaded] nur sie selbst. */
    fun conversation(mailId: Long, threaded: Boolean, hideTrashed: Boolean = false): Flow<List<MailRow>> =
        db.invalidationTracker.createFlow("mail", "mail_address", "overlay", "overlay_place").conflate()
            .map { query(if (threaded) MailListQuery.conversation(mailId, hideTrashed) else MailListQuery.single(mailId)) { it.toRow() } }
            .distinctUntilChanged()
            .flowOn(Dispatchers.IO)

    fun mail(id: Long): Flow<MailEntity?> = db.mails().observe(id)

    /** Der Text einer Mail, null solange er nicht auf dem Handy ist. */
    fun body(id: Long): Flow<String?> = db.mails().observeBody(id)
        .map { stored -> stored?.let { BodyCodec.unpack(it.html) } }
        .flowOn(Dispatchers.IO)

    fun details(id: Long): Flow<MailDetails?> = db.mails().observeBody(id).map { stored -> stored?.let { MailDetails.parse(it.details) } }.flowOn(Dispatchers.IO)

    /** Der lesbare Text, für die Fundstelle in einem Suchtreffer. */
    suspend fun plainText(id: Long): String? = db.mails().body(id)?.let { stored -> withContext(Dispatchers.Default) { MailText.of(BodyCodec.unpack(stored.html)) } }

    suspend fun folderNameOf(id: Long): String? = db.mails().folderNameOf(id)

    fun places(id: Long): Flow<List<MailPlace>> = db.mails().observePlaces(id)

    fun attachments(id: Long): Flow<List<AttachmentEntity>> = db.mails().observeAttachments(id)

    /** Text und Anhangliste einer Mail ablegen und durchsuchbar machen. */
    suspend fun storeBody(
        mailId: Long, html: String, plainText: String, attachments: List<AttachmentEntity>, now: Long, details: String = "{}", blockedRemote: Int = 0,
    ) {
        val packed = BodyCodec.pack(html)
        db.useWriterConnection { connection ->
            connection.immediateTransaction {
                val mails = db.mails()
                // Gelöscht, oder ein anderer Durchgang war schneller.
                val mail = mails.byId(mailId)?.takeIf { it.bodyState != BodyState.STORED } ?: return@immediateTransaction
                mails.upsertBody(MailBodyEntity(mailId, packed, details, blockedRemote, now))
                mails.upsertAttachments(attachments)
                mails.setBodyState(mailId, BodyState.STORED)
                // Spam schickt der Server ohne Vorschau.
                if (mail.preview.isBlank()) mails.setPreview(mailId, plainText.take(PREVIEW_FROM).replace(SPACES, " ").trim().take(PREVIEW))
                // Die Zeile weiß nur, ob es Anhänge gibt.
                if (attachments.any { !it.inline }) mails.setAttachmentCount(mailId, attachments.count { !it.inline })
                SearchIndex.removeText(this, mailId)
                SearchIndex.putText(this, mailId, plainText)
                val names = attachments.filter { !it.inline }.map { it.name }
                if (names.isNotEmpty()) {
                    SearchIndex.removeHead(this, mailId)
                    SearchIndex.putHead(
                        this, mailId, listOfNotNull(mail.subject, mail.subjectOriginal).joinToString(" "), "${mail.fromName} ${mail.fromAddress}",
                        namesOf(mail.recipients), names.joinToString(" "),
                    )
                }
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
        const val PREVIEW = 200
        const val PREVIEW_FROM = 2_000
        val SPACES = Regex("\\s+")
        const val SEARCH_PAUSE_MS = 2_000L

        // Ohne Platzhalter: Die Gesamtzahl zu zählen, hieße bei jeder Änderung den ganzen Ordner lesen.
        val PAGING = PagingConfig(pageSize = 60, prefetchDistance = 60, initialLoadSize = 60, enablePlaceholders = false, maxSize = 600)
    }
}
