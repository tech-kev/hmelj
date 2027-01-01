package com.hmelj.app.sync

import androidx.room.useReaderConnection
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.mail.MailAnswers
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
import java.io.File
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
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive

enum class LoadOutcome {
    DONE,

    /** Diese eine Mail oder Datei kann der Server nicht liefern. */
    FAILED,

    /** Die App kennt die neue Nummerierung eines Ordners noch nicht. Erst abgleichen, dann weiter. */
    STALE,

    /** Der Server oder der Mailserver dahinter antwortet nicht. */
    OFFLINE,
    SIGNED_OUT,

    /** Zu wenig Platz auf dem Handy. */
    FULL,
}

/**
 * Lädt Texte, eingebettete Bilder und Anhänge. Was fehlt, steht in der Datenbank, nirgends
 * sonst: Ein Abbruch kostet höchstens die Anfragen, die gerade liefen.
 *
 * Aufgeschoben wird eine Mail nur, wenn es sicher an ihr liegt: Der Server nennt nicht
 * lesbare Mails genauso wie alle, wenn sein Mailserver weg ist. Im Zweifel fragt [works]
 * nach einer Mail, die schon einmal ankam.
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
    private val pauses: LoginPauses = LoginPauses(now),
) {
    private class Wanted(
        val id: Long, val accountId: String, val folder: String, val uid: String, val uidv: String?, val confirmed: Boolean, val messageId: String?, val date: Long,
        val fromAddress: String,
    )
    private class WantedFile(val mailId: Long, val position: Int, val contentId: String?, val accountId: String, val folder: String, val uid: String, val uidv: String?)

    /**
     * Ein Durchgang. Antwortet ein Konto nicht, etwa nach geändertem Passwort, lässt er es für
     * diesmal aus. Die übrigen laden weiter, und am Ende steht der schlechteste Ausgang.
     */
    private class Pass {
        val paused = HashSet<String>()
        var worst = LoadOutcome.DONE

        fun note(outcome: LoadOutcome) {
            worst = maxOf(worst, outcome)
        }

        fun pause(accountId: String) {
            paused += accountId
            note(LoadOutcome.OFFLINE)
        }

        /** Keine Anmeldung, kein Platz: Das gilt für alle Konten. */
        val over get() = worst > LoadOutcome.OFFLINE
    }

    private val recent = Mutex()
    private val all = Mutex()
    private val locks = ConcurrentHashMap<Pair<Long, Int>, Mutex>()

    /** Nur wenige Dateien eines Kontos zugleich: Bei falschem Passwort wäre sonst jede offene Anfrage eine falsche Anmeldung, bevor die Pause greift. */
    private val lanes = ConcurrentHashMap<String, Semaphore>()
    private val speed = MutableStateFlow<Double?>(null)

    /** Texte je Sekunde, solange [loadAll] läuft. Null: Es läuft nicht oder ist noch nicht bekannt. */
    val perSecond: StateFlow<Double?> = speed

    private val active = MutableStateFlow<Map<Pair<Long, Int>, Float>>(emptyMap())

    /** Wie weit Anhänge gerade geladen sind (Mail und Stelle), von 0 bis 1. */
    val progress: StateFlow<Map<Pair<Long, Int>, Float>> = active

    /** Neue Mails sollen sofort lesbar sein, auch ohne WLAN. Anhänge und alles andere warten darauf. */
    suspend fun loadRecent(): LoadOutcome = withDatabaseErrors(::onError) {
        // Wer alles lädt, fängt ohnehin bei den neuesten an.
        if (all.isLocked || !recent.tryLock()) return@withDatabaseErrors LoadOutcome.DONE
        try {
            db.mails().retryFailedBodies(now())
            val since = now() - RECENT_DAYS.days.inWholeMilliseconds
            val pass = Pass()
            loadBodies(pass) { maxOf(since, it) }
            if (!pass.over && unmetered() && wantsAll()) loadFiles(pass)
            pass.worst
        } finally {
            recent.unlock()
        }
    }

    /** Der ganze gewünschte Bestand. */
    suspend fun loadAll(): LoadOutcome = withDatabaseErrors(::onError) {
        all.withLock {
            try {
                db.mails().retryFailedBodies(now())
                val pass = Pass()
                loadBodies(pass, measure = true) { it }
                if (!pass.over) loadFiles(pass)
                pass.worst
            } finally {
                speed.value = null
            }
        }
    }

    /** Der Text der Mail, die gerade offen ist, vor allen anderen. */
    suspend fun loadNow(mailId: Long): LoadOutcome = withDatabaseErrors(::onError) {
        val mail = db.mails().byId(mailId) ?: return@withDatabaseErrors LoadOutcome.DONE
        if (mail.bodyState == BodyState.STORED) return@withDatabaseErrors LoadOutcome.DONE
        val wanted = query(listOf(mailId)).ifEmpty { return@withDatabaseErrors LoadOutcome.DONE }
        val outcome = request(wanted, whole = false)
        if (outcome == LoadOutcome.DONE && db.mails().byId(mailId)?.bodyState == BodyState.FAILED) LoadOutcome.FAILED else outcome
    }

    private fun onError(full: Boolean) = if (full) LoadOutcome.FULL else LoadOutcome.OFFLINE

    /** Ein eingebettetes Bild, das die Ansicht gerade braucht. Fehlt es noch, wird es jetzt geladen. */
    suspend fun inlineImage(mailId: Long, contentId: String): AttachmentEntity? {
        val known = db.mails().inlineImage(mailId, contentId) ?: return null
        if (known.storedPath != null) return known
        loadAttachment(mailId, known.position)
        return db.mails().inlineImage(mailId, contentId)?.takeIf { it.storedPath != null }
    }

    /** Ein Anhang auf Wunsch, auch ein alter. */
    suspend fun loadAttachment(mailId: Long, position: Int): LoadOutcome = withDatabaseErrors(::onError) {
        val file = wantedFiles("t.mailId = $mailId AND t.position = $position", 1).firstOrNull() ?: return@withDatabaseErrors LoadOutcome.DONE
        load(file)
    }

    // Texte

    private suspend fun loadBodies(pass: Pass, measure: Boolean = false, since: (Long) -> Long) {
        val started = System.nanoTime()
        var loaded = 0
        for (tier in TIERS) {
            // Wie oft ein Konto nacheinander nichts gebracht hat.
            val empty = HashMap<String, Int>()
            while (true) {
                if (freeBytes() < MIN_FREE_BYTES) return pass.note(LoadOutcome.FULL)
                db.accounts().all().filter { pauses.of(it.id) != null }.forEach { pass.pause(it.id) }
                val next = db.accounts().all().filter { it.id !in pass.paused }.flatMap { account -> missing(account.id, tier, since(db.offlineSince(account, now()))) }
                    .sortedByDescending { it.second }.take(CHUNK).map { it.first }
                if (next.isEmpty()) break
                val wanted = query(next)
                // Ohne Adresse am Server lässt sich nichts laden.
                val lost = next - wanted.mapTo(HashSet()) { it.id }
                if (lost.isNotEmpty()) db.mails().bodiesFailed(lost, now())
                val outcomes = coroutineScope {
                    val parallel = Semaphore(PARALLEL)
                    wanted.groupBy { it.accountId to it.folder }.values.flatMap { it.chunked(PER_REQUEST) }
                        .map { group -> async { parallel.withPermit { group.first().accountId to request(group, whole = true) } } }.awaitAll()
                }
                for ((account, outcome) in outcomes) if (outcome == LoadOutcome.OFFLINE) pass.pause(account) else pass.note(outcome)
                if (pass.over) return
                for ((account, asked) in wanted.groupBy({ it.accountId }, { it.id })) {
                    val stored = asked.size - db.mails().stillMissing(asked)
                    loaded += stored
                    if (stored > 0) empty -= account
                    else if (empty.merge(account, 1, Int::plus)!! >= MAX_EMPTY) pass.pause(account)
                }
                if (measure && loaded > 0) speed.value = loaded * 1e9 / (System.nanoTime() - started)
                // Der Server antwortet nach 15 Sekunden mit dem, was er bis dahin hat. Das kann auch nichts sein.
                val waiting = wanted.mapTo(HashSet()) { it.accountId } - pass.paused
                if (waiting.isNotEmpty() && waiting.all { it in empty }) delay(EMPTY_PAUSE_MS * waiting.maxOf { empty.getValue(it) })
            }
        }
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
            "SELECT m.id, m.accountId, f.path, a.uid, f.uidValidity, a.confirmed, m.messageId, m.date, m.fromAddress, MIN(CASE WHEN a.confirmed THEN 0 ELSE 1 END * 1000000000 + a.folderId) " +
                "FROM mail m JOIN mail_address a ON a.mailId = m.id AND a.uid IS NOT NULL " +
                "JOIN folder f ON f.id = a.folderId WHERE m.id IN (${ids.joinToString()}) GROUP BY m.id ORDER BY m.date DESC",
        ) { statement ->
            fun text(column: Int) = if (statement.isNull(column)) null else statement.getText(column)
            buildList {
                while (statement.step()) {
                    add(
                        Wanted(
                            statement.getLong(0), statement.getText(1), statement.getText(2), statement.getText(3), text(4), statement.getLong(5) != 0L, text(6),
                            statement.getLong(7), statement.getText(8),
                        ),
                    )
                }
            }
        }
    }

    /** Eine Anfrage nach Texten desselben Ordners. Null im zweiten Teil heißt: keine brauchbare Antwort, der erste sagt warum. */
    private suspend fun ask(group: List<Wanted>, whole: Boolean): Pair<LoadOutcome, BodiesAnswer?> {
        val client = client() ?: return LoadOutcome.SIGNED_OUT to null
        val first = group.first()
        if (pauses.of(first.accountId) != null) return LoadOutcome.OFFLINE to null
        val kind = db.accounts().byId(first.accountId)?.kind ?: return LoadOutcome.DONE to null
        val request = BodiesRequest(group.map { uidForServer(it.uid, kind) }, whole = whole, uidv = first.uidv)
        val path = "api/messages/${encodePath(first.folder)}/bodies?account=${encodePath(first.accountId)}"
        return when (val result = client.post(path, request, BodiesRequest.serializer(), BodiesAnswer.serializer())) {
            is ServerResult.Success -> {
                if (LoginPauses.CODE in result.value.reasons.values) pauses.pause(first.accountId, result.value.retryAfter)
                LoadOutcome.DONE to result.value
            }
            ServerResult.SignedOut -> LoadOutcome.SIGNED_OUT to null
            is ServerResult.Rejected if result.status == RENUMBERED -> LoadOutcome.STALE to null
            // Keine andere Ablehnung sagt etwas über eine einzelne Mail.
            is ServerResult.Failure -> LoadOutcome.OFFLINE.also { pauses.note(first.accountId, result) } to null
        }
    }

    private suspend fun request(group: List<Wanted>, whole: Boolean): LoadOutcome {
        val (outcome, answer) = ask(group, whole)
        if (answer == null) {
            if (outcome == LoadOutcome.STALE) db.mails().postponeBodies(group.map { it.id }, now() + STALE_PAUSE_MS)
            // Kommt keine einzige an, sieht das aus wie ein Ausfall. Liefert das Konto sonst, liegt es an diesen Mails.
            if (outcome != LoadOutcome.OFFLINE || pauses.of(group.first().accountId) != null || !works(group.first().accountId)) return outcome
            db.mails().bodiesLater(group.map { it.id }, now())
            return LoadOutcome.DONE
        }
        val places = group.withIndex().associate { (i, mail) -> mail.uid to i }
        val strange = ArrayList<Long>()
        var lastGood = -1
        for (message in answer.messages) {
            val place = message["uid"]?.jsonPrimitive?.content?.let(places::get) ?: continue
            lastGood = maxOf(lastGood, place)
            if (isTheSame(group[place], message)) store(group[place], message) else strange += group[place].id
        }
        // Eine abgelehnte Anmeldung sagt nichts über die Mail.
        val refused = LoginPauses.CODE in answer.reasons.values
        val failed = answer.failed.mapNotNull { places[(it as? JsonPrimitive)?.content] }.filter { answer.reasons[group[it].uid] != LoginPauses.CODE }
        // Ältere Server nennen keinen Grund. Sie fragen der Reihe nach: Kam danach noch eine an, lag es an der Mail selbst.
        val sure = failed.filter { place ->
            when (answer.reasons[group[place].uid]) {
                "later" -> false
                "unreadable" -> true
                else -> place < lastGood || (lastGood < 0 && works(group.first().accountId))
            }
        }
        // Andere kamen an: Der Mailserver ist da.
        val later = if (answer.messages.isNotEmpty() || sure.isNotEmpty()) failed - sure.toSet() else emptyList()
        if (later.isNotEmpty()) db.mails().bodiesLater(later.map { group[it].id }, now())
        val gone = answer.gone.mapNotNull { places[it.content] }
        (sure + gone).ifEmpty { null }?.let { list -> db.mails().bodiesFailed(list.map { group[it].id }, now()) }
        if (strange.isNotEmpty()) db.mails().postponeBodies(strange, now() + STALE_PAUSE_MS)
        return when {
            strange.isNotEmpty() -> LoadOutcome.STALE
            refused -> LoadOutcome.OFFLINE
            failed.size > sure.size + later.size && answer.messages.isEmpty() -> LoadOutcome.OFFLINE
            else -> LoadOutcome.DONE
        }
    }

    /** Erreicht hmelj den Mailserver des Kontos? Gefragt wird nach einer Mail, deren Text schon einmal ankam. */
    private suspend fun works(accountId: String): Boolean {
        val known = db.mails().oldestStored(accountId) ?: return false
        val answer = ask(query(listOf(known)).ifEmpty { return false }, whole = true).second ?: return false
        return answer.messages.isNotEmpty() || answer.gone.isNotEmpty()
    }

    /**
     * Gehört dieser Text wirklich zu [mail]? Die Nummer allein genügt nicht, der Ordner kann
     * neu nummeriert sein, ohne dass die App es schon weiß.
     */
    private suspend fun isTheSame(mail: Wanted, message: JsonObject): Boolean {
        val kind = db.accounts().byId(mail.accountId)?.kind
        val numbered = kind == AccountKind.IMAP || kind == AccountKind.GMAIL
        // Der Server hat die Nummerierung geprüft, oder er kennt keine.
        if (mail.confirmed && (mail.uidv != null || !numbered)) return true
        fun text(name: String) = (message[name] as? JsonPrimitive)?.contentOrNull
        val messageId = text("messageId")?.trim()?.removeSurrounding("<", ">")?.ifEmpty { null }
        if (messageId != null && mail.messageId != null) return messageId == mail.messageId
        val from = ((message["from"] as? JsonArray)?.firstOrNull() as? JsonObject)?.get("address") as? JsonPrimitive
        return !numbered || (text("date")?.let(::parseDate) == mail.date && from?.contentOrNull.orEmpty().equals(mail.fromAddress, ignoreCase = true))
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
        val answered = (message["flags"] as? JsonArray).orEmpty().any { (it as? JsonPrimitive)?.contentOrNull == MailAnswers.RECEIPT_SENT }
        val details = JsonObject(message - NOT_KEPT + ("receiptSent" to JsonPrimitive(answered)))
        mails.storeBody(
            mail.id, shown, if (html == null) text else MailText.of(html), attachments, now(), details.toString(),
            message["blockedRemote"]?.jsonPrimitive?.contentOrNull?.toIntOrNull() ?: 0,
        )
    }

    // Dateien

    private suspend fun loadFiles(pass: Pass) {
        val since = now() - ATTACHMENT_AGE_MS
        for (account in db.accounts().all()) {
            if (pauses.of(account.id) != null) pass.pause(account.id)
            while (account.id !in pass.paused) {
                val next = wantedFiles("m.accountId = ${quoted(account.id)} AND t.retryAt <= ${now()} AND (t.inline = 1 OR m.date >= $since)", FILE_CHUNK)
                if (next.isEmpty()) break
                for (file in next) {
                    if (freeBytes() < MIN_FREE_BYTES) return pass.note(LoadOutcome.FULL)
                    val outcome = load(file)
                    if (outcome == LoadOutcome.DONE) continue
                    if (outcome == LoadOutcome.SIGNED_OUT || outcome == LoadOutcome.FULL) return pass.note(outcome)
                    // Erst abgleichen, mit den alten Nummern geht hier nichts mehr.
                    if (outcome == LoadOutcome.STALE) {
                        pass.paused += account.id
                        pass.note(outcome)
                        break
                    }
                    // Auch eine einzelne kaputte Datei sieht aus wie ein Ausfall. Sie darf die übrigen nicht aufhalten.
                    if (!works(file.accountId)) {
                        pass.pause(account.id)
                        break
                    }
                    db.mails().attachmentFailed(file.mailId, file.position, now())
                }
            }
        }
    }

    private fun quoted(text: String) = "'${text.replace("'", "''")}'"

    private suspend fun wantedFiles(where: String, limit: Int): List<WantedFile> = db.useReaderConnection { connection ->
        connection.usePrepared(
            "SELECT t.mailId, t.position, CASE WHEN t.inline THEN t.contentId END, m.accountId, f.path, a.uid, f.uidValidity, MIN(a.folderId) FROM attachment t " +
                "JOIN mail m ON m.id = t.mailId JOIN mail_address a ON a.mailId = m.id AND a.uid IS NOT NULL JOIN folder f ON f.id = a.folderId " +
                "WHERE t.storedPath IS NULL AND $where GROUP BY t.mailId, t.position ORDER BY m.date DESC LIMIT $limit",
        ) { statement ->
            buildList {
                while (statement.step()) {
                    add(
                        WantedFile(
                            statement.getLong(0), statement.getInt(1), if (statement.isNull(2)) null else statement.getText(2),
                            statement.getText(3), statement.getText(4), statement.getText(5), if (statement.isNull(6)) null else statement.getText(6),
                        ),
                    )
                }
            }
        }
    }

    /** Ein Antippen und das Laden im Hintergrund können dieselbe Datei wollen. Der Zweite findet sie dann vor. */
    private suspend fun load(file: WantedFile): LoadOutcome = locks.getOrPut(file.mailId to file.position) { Mutex() }.withLock {
        if (wantedFiles("t.mailId = ${file.mailId} AND t.position = ${file.position}", 1).isEmpty()) LoadOutcome.DONE else lanes.getOrPut(file.accountId) { Semaphore(LANES) }.withPermit { download(file) }
    }.also { locks.remove(file.mailId to file.position) }

    private suspend fun download(file: WantedFile): LoadOutcome {
        val client = client() ?: return LoadOutcome.SIGNED_OUT
        if (pauses.of(file.accountId) != null) return LoadOutcome.OFFLINE
        val part = files.partial(file.mailId, file.position)
        val message = "api/message/${encodePath(file.folder)}/${encodePath(file.uid)}"
        val size = db.mails().attachment(file.mailId, file.position)?.size?.coerceAtLeast(1) ?: 1
        val key = file.mailId to file.position
        val which = if (file.contentId != null) "cid/${encodePath(file.contentId)}?" else "attachment/${file.position}?download=1&"
        val result = try {
            active.update { it + (key to 0f) }
            client.download("$message/${which}app=1&account=${encodePath(file.accountId)}${file.uidv?.let { "&uidv=${encodePath(it)}" }.orEmpty()}", part) { bytes ->
                val now = (bytes.toFloat() / size).coerceAtMost(1f)
                // Nicht jedes Stück einer großen Datei ist eine neue Zeichnung wert.
                active.update { if (now - (it[key] ?: 0f) >= .02f) it + (key to now) else it }
            }
        } finally {
            active.update { it - key }
        }
        if (result is ServerResult.Success && isTheFile(file, part)) {
            val target = files.target(file.mailId, file.position)
            if (!part.renameTo(target)) return LoadOutcome.FAILED
            db.mails().attachmentStored(file.mailId, file.position, target.path)
            return LoadOutcome.DONE
        }
        part.delete()
        return when (result) {
            is ServerResult.Success -> LoadOutcome.STALE
            ServerResult.SignedOut -> LoadOutcome.SIGNED_OUT
            // Ein volles Handy sieht beim Schreiben aus wie eine abgebrochene Verbindung.
            ServerResult.Offline -> if (freeBytes() < SPARE_BYTES) LoadOutcome.FULL else LoadOutcome.OFFLINE
            is ServerResult.Rejected -> when {
                pauses.note(file.accountId, result) || result.code == TRY_AGAIN -> LoadOutcome.OFFLINE
                result.status == RENUMBERED -> LoadOutcome.STALE
                else -> LoadOutcome.FAILED
            }
        }
    }

    /** Ältere Server prüfen hier die Nummerierung nicht. Passt die Größe nicht, wird deshalb erst die Mail selbst geprüft. */
    private suspend fun isTheFile(file: WantedFile, part: File): Boolean {
        val known = db.mails().attachment(file.mailId, file.position) ?: return false
        if (known.size <= 0 || known.size == part.length()) return true
        val mail = query(listOf(file.mailId)).firstOrNull() ?: return false
        val message = ask(listOf(mail), whole = true).second?.messages?.firstOrNull() ?: return false
        return isTheSame(mail, message)
    }

    companion object {
        /** Darunter hört das Laden auf. Android selbst wird unter 500 MB unzuverlässig. */
        const val MIN_FREE_BYTES = 1_000_000_000L

        /** Darunter gilt ein Fehler beim Schreiben als volles Handy. */
        private const val SPARE_BYTES = 50_000_000L

        /** Der Ordner ist am Server neu nummeriert. */
        private const val RENUMBERED = 409

        /** So lange hat der Abgleich Zeit, die neuen Nummern zu bringen. */
        private const val STALE_PAUSE_MS = 60_000L

        /** Der Server ist da, aber der Mailserver dahinter gerade nicht. */
        private const val TRY_AGAIN = "try-again"

        private const val RECENT_DAYS = 14
        private const val CHUNK = 100
        private const val PER_REQUEST = 25
        private const val PARALLEL = 3
        private const val LANES = 3
        private const val FILE_CHUNK = 20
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
