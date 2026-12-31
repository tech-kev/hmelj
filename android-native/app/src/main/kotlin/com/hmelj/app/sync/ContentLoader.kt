package com.hmelj.app.sync

import androidx.room.useReaderConnection
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.mail.MailText
import com.hmelj.app.data.mail.PlainText
import com.hmelj.app.data.net.BodiesAnswer
import com.hmelj.app.data.net.BodiesRequest
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.WireAttachment
import com.hmelj.app.data.net.encodePath
import com.hmelj.app.data.storage.ATTACHMENT_AGE_MS
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.data.storage.offlineSince
import java.util.concurrent.ConcurrentHashMap
import kotlin.time.Duration.Companion.days
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive

enum class LoadOutcome {
    DONE,
    OFFLINE,
    SIGNED_OUT,

    /** Zu wenig Platz auf dem Handy. */
    FULL,
}

/** Nach so vielen Fehlversuchen gilt ein Text als nicht ladbar. */
const val MAX_BODY_ATTEMPTS = 5

/**
 * Lädt Texte, eingebettete Bilder und Anhänge. Was fehlt, steht in der Datenbank, nirgends
 * sonst: Ein Abbruch kostet höchstens die Anfragen, die gerade liefen.
 */
class ContentLoader(
    private val db: HmeljDatabase,
    private val mails: MailRepository,
    private val files: FileStore,
    private val client: () -> ServerClient?,
    /** WLAN oder anderes Netz ohne Mengenbegrenzung. */
    private val unmetered: () -> Boolean,
    /** Der Nutzer möchte alles auf dem Handy haben. */
    private val wantsAll: () -> Boolean,
    private val freeBytes: () -> Long = files::freeBytes,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private class Wanted(val id: Long, val accountId: String, val folder: String, val uid: String, val date: Long)
    private class WantedFile(val mailId: Long, val position: Int, val contentId: String?, val accountId: String, val folder: String, val uid: String)

    private val recent = Mutex()
    private val all = Mutex()
    private val locks = ConcurrentHashMap<Pair<Long, Int>, Mutex>()
    private val speed = MutableStateFlow<Double?>(null)

    /** Texte je Sekunde, solange [loadAll] läuft. Null: Es läuft nicht oder ist noch nicht bekannt. */
    val perSecond: StateFlow<Double?> = speed

    private val active = MutableStateFlow<Map<Pair<Long, Int>, Float>>(emptyMap())

    /** Wie weit Anhänge gerade geladen sind (Mail und Stelle), von 0 bis 1. */
    val progress: StateFlow<Map<Pair<Long, Int>, Float>> = active

    /** Neue Mails sollen sofort lesbar sein, auch ohne WLAN. Anhänge und alles andere warten darauf. */
    suspend fun loadRecent() {
        // Wer alles lädt, fängt ohnehin bei den neuesten an.
        if (all.isLocked || !recent.tryLock()) return
        try {
            val since = now() - RECENT_DAYS.days.inWholeMilliseconds
            val outcome = loadBodies { maxOf(since, it) }
            if (outcome == LoadOutcome.DONE && unmetered() && wantsAll()) loadFiles()
        } finally {
            recent.unlock()
        }
    }

    /** Der ganze gewünschte Bestand. */
    suspend fun loadAll(): LoadOutcome = all.withLock {
        try {
            db.mails().retryFailedBodies(MAX_BODY_ATTEMPTS)
            val outcome = loadBodies(measure = true) { it }
            if (outcome == LoadOutcome.DONE) loadFiles() else outcome
        } finally {
            speed.value = null
        }
    }

    /** Der Text der Mail, die gerade offen ist, vor allen anderen. */
    suspend fun loadNow(mailId: Long): LoadOutcome {
        val mail = db.mails().byId(mailId) ?: return LoadOutcome.DONE
        if (mail.bodyState == BodyState.STORED) return LoadOutcome.DONE
        val wanted = query(listOf(mailId)).ifEmpty { return LoadOutcome.DONE }
        return request(wanted, whole = false)
    }

    /** Ein eingebettetes Bild, das die Ansicht gerade braucht. Fehlt es noch, wird es jetzt geladen. */
    suspend fun inlineImage(mailId: Long, contentId: String): AttachmentEntity? {
        val known = db.mails().inlineImage(mailId, contentId) ?: return null
        if (known.storedPath != null) return known
        loadAttachment(mailId, known.position)
        return db.mails().inlineImage(mailId, contentId)?.takeIf { it.storedPath != null }
    }

    /** Ein Anhang auf Wunsch, auch ein alter. */
    suspend fun loadAttachment(mailId: Long, position: Int): LoadOutcome {
        val file = wantedFiles("t.mailId = $mailId AND t.position = $position", 1).firstOrNull() ?: return LoadOutcome.DONE
        return load(file)
    }

    // Texte

    private suspend fun loadBodies(measure: Boolean = false, since: (Long) -> Long): LoadOutcome {
        val started = System.nanoTime()
        var loaded = 0
        for (tier in TIERS) {
            var empty = 0
            while (true) {
                if (freeBytes() < MIN_FREE_BYTES) return LoadOutcome.FULL
                val next = db.accounts().all().flatMap { account -> missing(account.id, tier, since(db.offlineSince(account, now()))) }
                    .sortedByDescending { it.second }.take(CHUNK).map { it.first }
                if (next.isEmpty()) break
                val wanted = query(next)
                // Ohne Adresse am Server lässt sich nichts laden.
                val lost = next - wanted.mapTo(HashSet()) { it.id }
                if (lost.isNotEmpty()) db.mails().bodiesFailed(lost)
                val outcomes = coroutineScope {
                    val parallel = Semaphore(PARALLEL)
                    wanted.groupBy { it.accountId to it.folder }.values.flatMap { it.chunked(PER_REQUEST) }
                        .map { group -> async { parallel.withPermit { request(group, whole = true) } } }.awaitAll()
                }
                outcomes.filter { it != LoadOutcome.DONE }.maxOrNull()?.let { return it }
                val stored = next.size - db.mails().stillMissing(next)
                loaded += stored
                if (measure && loaded > 0) speed.value = loaded * 1e9 / (System.nanoTime() - started)
                // Der Server antwortet nach 15 Sekunden mit dem, was er bis dahin hat. Das kann auch nichts sein.
                if (stored > 0) empty = 0 else if (++empty >= MAX_EMPTY) return LoadOutcome.OFFLINE else delay(EMPTY_PAUSE_MS * empty)
            }
        }
        return LoadOutcome.DONE
    }

    private suspend fun missing(accountId: String, tier: String, since: Long): List<Pair<Long, Long>> = db.useReaderConnection { connection ->
        connection.usePrepared(
            "SELECT m.id, m.date FROM mail m WHERE m.bodyState = 0 AND m.accountId = ? AND m.date >= ? AND m.orphanedAt IS NULL AND EXISTS " +
                "(SELECT 1 FROM mail_address a JOIN folder f ON f.id = a.folderId WHERE a.mailId = m.id AND $tier) ORDER BY m.date DESC LIMIT $CHUNK",
        ) { statement ->
            statement.bindText(1, accountId)
            statement.bindLong(2, since)
            buildList { while (statement.step()) add(statement.getLong(0) to statement.getLong(1)) }
        }
    }

    private suspend fun query(ids: List<Long>): List<Wanted> = db.useReaderConnection { connection ->
        connection.usePrepared(
            "SELECT m.id, m.accountId, f.path, a.uid, m.date, MIN(a.folderId) FROM mail m JOIN mail_address a ON a.mailId = m.id AND a.uid IS NOT NULL " +
                "JOIN folder f ON f.id = a.folderId WHERE m.id IN (${ids.joinToString()}) GROUP BY m.id ORDER BY m.date DESC",
        ) { statement ->
            buildList {
                while (statement.step()) add(Wanted(statement.getLong(0), statement.getText(1), statement.getText(2), statement.getText(3), statement.getLong(4)))
            }
        }
    }

    private suspend fun request(group: List<Wanted>, whole: Boolean): LoadOutcome {
        val client = client() ?: return LoadOutcome.SIGNED_OUT
        val first = group.first()
        val kind = db.accounts().byId(first.accountId)?.kind ?: return LoadOutcome.DONE
        val request = BodiesRequest(group.map { uidForServer(it.uid, kind) }, whole = whole)
        val path = "api/messages/${encodePath(first.folder)}/bodies?account=${encodePath(first.accountId)}"
        val answer = when (val result = client.post(path, request, BodiesRequest.serializer(), BodiesAnswer.serializer())) {
            is ServerResult.Success -> result.value
            ServerResult.Offline -> return LoadOutcome.OFFLINE
            ServerResult.SignedOut -> return LoadOutcome.SIGNED_OUT
            is ServerResult.Rejected -> {
                if (result.code == TRY_AGAIN) return LoadOutcome.OFFLINE
                // Zum Beispiel neu nummeriert: Der nächste Abgleich bringt die richtigen Nummern.
                db.mails().bodiesFailed(group.map { it.id })
                return LoadOutcome.DONE
            }
        }
        val byUid = group.associateBy { it.uid }
        for (message in answer.messages) message["uid"]?.jsonPrimitive?.content?.let { byUid[it] }?.let { store(it, message) }
        val gone = (answer.gone.map { it.content } + answer.failed.mapNotNull { (it as? JsonPrimitive)?.content }).mapNotNull { byUid[it]?.id }
        if (gone.isNotEmpty()) db.mails().bodiesFailed(gone)
        return LoadOutcome.DONE
    }

    private suspend fun store(mail: Wanted, message: JsonObject) = withContext(Dispatchers.Default) {
        val html = message["html"]?.jsonPrimitive?.contentOrNull
        val text = message["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val shown = html ?: PlainText.toHtml(text)
        val listed = message["attachments"]?.jsonArray.orEmpty().map { ServerJson.decodeFromJsonElement(WireAttachment.serializer(), it) }
        val attachments = listed.mapIndexed { i, file ->
            AttachmentEntity(
                mail.id, file.index ?: i, file.filename ?: "Anhang ${i + 1}", file.contentType ?: "application/octet-stream", file.size ?: 0,
                file.cid?.trim('<', '>'), file.inlineUsed, storedPath = null, openedAt = null,
            )
            // Bilder, die der Server schon in den Text eingesetzt hat, werden nicht noch einmal gebraucht.
        }.filter { !it.inline || (it.contentId != null && "cid:" in shown) }
        val details = JsonObject(message - NOT_KEPT)
        mails.storeBody(
            mail.id, shown, if (html == null) text else MailText.of(html), attachments, now(), details.toString(),
            message["blockedRemote"]?.jsonPrimitive?.contentOrNull?.toIntOrNull() ?: 0,
        )
    }

    // Dateien

    private suspend fun loadFiles(): LoadOutcome {
        val since = now() - ATTACHMENT_AGE_MS
        while (true) {
            val next = wantedFiles("t.attempts < $MAX_FILE_ATTEMPTS AND (t.inline = 1 OR m.date >= $since)", FILE_CHUNK)
            if (next.isEmpty()) return LoadOutcome.DONE
            for (file in next) {
                if (freeBytes() < MIN_FREE_BYTES) return LoadOutcome.FULL
                val outcome = load(file)
                if (outcome != LoadOutcome.DONE) return outcome
            }
        }
    }

    private suspend fun wantedFiles(where: String, limit: Int): List<WantedFile> = db.useReaderConnection { connection ->
        connection.usePrepared(
            "SELECT t.mailId, t.position, CASE WHEN t.inline THEN t.contentId END, m.accountId, f.path, a.uid, MIN(a.folderId) FROM attachment t " +
                "JOIN mail m ON m.id = t.mailId JOIN mail_address a ON a.mailId = m.id AND a.uid IS NOT NULL JOIN folder f ON f.id = a.folderId " +
                "WHERE t.storedPath IS NULL AND $where GROUP BY t.mailId, t.position ORDER BY m.date DESC LIMIT $limit",
        ) { statement ->
            buildList {
                while (statement.step()) {
                    add(
                        WantedFile(
                            statement.getLong(0), statement.getInt(1), if (statement.isNull(2)) null else statement.getText(2),
                            statement.getText(3), statement.getText(4), statement.getText(5),
                        ),
                    )
                }
            }
        }
    }

    /** Ein Antippen und das Laden im Hintergrund können dieselbe Datei wollen. Der Zweite findet sie dann vor. */
    private suspend fun load(file: WantedFile): LoadOutcome = locks.getOrPut(file.mailId to file.position) { Mutex() }.withLock {
        if (wantedFiles("t.mailId = ${file.mailId} AND t.position = ${file.position}", 1).isEmpty()) LoadOutcome.DONE else download(file)
    }.also { locks.remove(file.mailId to file.position) }

    private suspend fun download(file: WantedFile): LoadOutcome {
        val client = client() ?: return LoadOutcome.SIGNED_OUT
        val part = files.partial(file.mailId, file.position)
        val message = "api/message/${encodePath(file.folder)}/${encodePath(file.uid)}"
        val size = db.mails().attachment(file.mailId, file.position)?.size?.coerceAtLeast(1) ?: 1
        val key = file.mailId to file.position
        val which = if (file.contentId != null) "cid/${encodePath(file.contentId)}?" else "attachment/${file.position}?download=1&"
        val result = try {
            active.update { it + (key to 0f) }
            client.download("$message/${which}account=${encodePath(file.accountId)}", part) { bytes ->
                val now = (bytes.toFloat() / size).coerceAtMost(1f)
                // Nicht jedes Stück einer großen Datei ist eine neue Zeichnung wert.
                active.update { if (now - (it[key] ?: 0f) >= .02f) it + (key to now) else it }
            }
        } finally {
            active.update { it - key }
        }
        return when (result) {
            is ServerResult.Success -> {
                val target = files.target(file.mailId, file.position)
                if (part.renameTo(target)) db.mails().attachmentStored(file.mailId, file.position, target.path)
                else db.mails().attachmentFailed(file.mailId, file.position)
                LoadOutcome.DONE
            }
            ServerResult.Offline -> {
                part.delete()
                // Auch eine einzelne kaputte Datei sieht so aus. Sie darf die übrigen nicht für immer aufhalten.
                db.mails().attachmentFailed(file.mailId, file.position)
                LoadOutcome.OFFLINE
            }
            ServerResult.SignedOut -> LoadOutcome.SIGNED_OUT
            is ServerResult.Rejected -> {
                part.delete()
                if (result.code == TRY_AGAIN) return LoadOutcome.OFFLINE
                db.mails().attachmentFailed(file.mailId, file.position)
                LoadOutcome.DONE
            }
        }
    }

    companion object {
        /** Darunter hört das Laden auf. Android selbst wird unter 500 MB unzuverlässig. */
        const val MIN_FREE_BYTES = 1_000_000_000L

        /** Der Server ist da, aber der Mailserver dahinter gerade nicht. */
        private const val TRY_AGAIN = "try-again"

        private const val RECENT_DAYS = 14
        private const val CHUNK = 100
        private const val PER_REQUEST = 25
        private const val PARALLEL = 3
        private const val FILE_CHUNK = 20
        private const val MAX_FILE_ATTEMPTS = 5
        private const val MAX_EMPTY = 4
        private const val EMPTY_PAUSE_MS = 2_000L

        /** Posteingänge, dann alles Übrige, Spam und Papierkorb zuletzt. Innerhalb jeweils neueste zuerst. */
        private val TIERS = listOf("f.role = 'inbox'", "(f.role IS NULL OR f.role NOT IN ('junk', 'trash'))", "1")

        /** Steht schon in der Zeile oder in eigenen Tabellen. */
        private val NOT_KEPT = setOf("html", "text", "attachments", "flags", "uid", "blockedRemote", "__v")
    }
}

/** IMAP und Gmail zählen Mails, die übrigen Anbieter benennen sie. */
fun uidForServer(uid: String, accountKind: String): JsonPrimitive =
    if (accountKind == AccountKind.IMAP || accountKind == AccountKind.GMAIL) JsonPrimitive(uid.toLongOrNull()) else JsonPrimitive(uid)
