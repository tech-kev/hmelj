package com.hmelj.app.data.storage

import androidx.room.Transactor
import androidx.room.useReaderConnection
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.OfflineScope
import kotlin.time.Duration.Companion.days
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.withContext

data class AccountProgress(val account: AccountEntity, val stored: Int, val total: Int)

data class OfflineStatus(
    val accounts: List<AccountProgress>,
    /** Texte, die noch fehlen und sich laden lassen. Was der Server gerade nicht lesen kann, zählt erst zum nächsten Versuch wieder. */
    val missing: Int,
    val usedBytes: Long,
    /** Schätzung, was noch dazukommt. */
    val neededBytes: Long,
    val freeBytes: Long,
) {
    val stored: Int get() = accounts.sumOf { it.stored }
    val total: Int get() = accounts.sumOf { it.total }
}

/** Ab welchem Datum die Texte eines Kontos auf dem Handy liegen sollen. */
suspend fun HmeljDatabase.offlineSince(account: AccountEntity, now: Long): Long = when (account.offlineScope) {
    OfflineScope.YEAR -> now - 365.days.inWholeMilliseconds
    OfflineScope.NEWEST -> mails().dateOfNumber(account.id, NEWEST_COUNT - 1) ?: Long.MIN_VALUE
    else -> Long.MIN_VALUE
}

/** Was auf dem Handy liegt und was noch fehlt, immer aus der Datenbank gezählt. */
class OfflineStatusReader(private val db: HmeljDatabase, private val files: FileStore, private val now: () -> Long = System::currentTimeMillis) {

    /** Der letzte bekannte Stand. Neu zu zählen dauert bei sehr vielen Mails Sekunden. */
    @Volatile
    var last: OfflineStatus? = null
        private set

    fun observe(): Flow<OfflineStatus> = db.invalidationTracker.createFlow("mail", "account", "attachment").conflate()
        .map { read() }
        .distinctUntilChanged()
        // Beim Laden ändert sich alles mehrmals je Sekunde, und bei sehr vielen Mails kostet jedes Zählen spürbar Strom.
        .onEach { delay(REFRESH_MS) }
        .flowOn(Dispatchers.IO)

    /** Fragt auch die Platte, deshalb nie auf dem Hauptfaden. */
    suspend fun read(): OfflineStatus = withContext(Dispatchers.IO) {
        val accounts = db.accounts().all()
        var missing = 0
        var needed = 0L
        val recent = now() - ATTACHMENT_AGE_MS
        val progress = accounts.map { account ->
            val since = db.offlineSince(account, now())
            // Verwaiste Mails warten nur darauf, wieder aufzutauchen. Sie zählen nicht mit.
            val here = "accountId = ? AND date >= ?"
            fun count(state: String) = "(SELECT COUNT(*) FROM mail WHERE $state AND $here) - (SELECT COUNT(*) FROM mail WHERE orphanedAt IS NOT NULL AND +$state AND $here)"
            val numbers = db.useReaderConnection { connection ->
                connection.numbers(
                    "SELECT ${count("bodyState = 1")}, ${count("bodyState = 0")}, ${count("bodyState = 2")}, " +
                        // Geschätzt: Der Text liegt gepackt da, dazu die Suche. Von großen Mails ist das meiste Anhang.
                        "(SELECT COALESCE(SUM(MIN(size * 35 / 100, $LARGEST_TEXT) + $PER_MAIL), 0) FROM mail WHERE bodyState = 0 AND $here), " +
                        "(SELECT COALESCE(SUM(MAX(size * 74 / 100 - $LARGEST_TEXT, 0)), 0) FROM mail WHERE bodyState = 0 AND attachmentCount > 0 AND $here AND date >= ?), " +
                        "(SELECT COUNT(*) FROM mail WHERE bodyState = 2 AND bodyRetryAt > ${now()} AND $here)",
                    List(6) { listOf(account.id, since) }.flatten() + List(3) { listOf(account.id, since) }.flatten().let { it.take(4) + recent + it.drop(4) },
                )
            }
            val (stored, open, failed) = numbers
            missing += (open + failed - numbers[5]).toInt()
            needed += numbers[3] + numbers[4]
            AccountProgress(account, stored.toInt(), (stored + open + failed).toInt())
        }
        val database = db.useReaderConnection { connection ->
            connection.numbers("SELECT (SELECT page_count FROM pragma_page_count) - (SELECT freelist_count FROM pragma_freelist_count), (SELECT page_size FROM pragma_page_size)", emptyList())
        }
        val attached = db.useReaderConnection { connection ->
            connection.numbers(
                "SELECT COALESCE(SUM(CASE WHEN t.storedPath IS NOT NULL THEN t.size ELSE 0 END), 0), " +
                    "COALESCE(SUM(CASE WHEN t.storedPath IS NULL AND m.date >= ? THEN t.size ELSE 0 END), 0) FROM attachment t JOIN mail m ON m.id = t.mailId",
                listOf(recent),
            )
        }
        OfflineStatus(progress, missing, database[0] * database[1] + attached[0], needed + attached[1], files.freeBytes()).also { last = it }
    }

    private suspend fun Transactor.numbers(sql: String, args: List<Any>): List<Long> = usePrepared(sql) { statement ->
        args.forEachIndexed { i, arg -> if (arg is Long) statement.bindLong(i + 1, arg) else statement.bindText(i + 1, arg as String) }
        statement.step()
        List(statement.getColumnCount()) { statement.getLong(it) }
    }

    private companion object {
        const val REFRESH_MS = 3_000L
        const val LARGEST_TEXT = 100_000
        const val PER_MAIL = 2_000
    }
}

/** So viele Mails je Konto bei „Nur neueste“, wie die Vorgabe im Web. */
const val NEWEST_COUNT = 300

/** Anhänge jüngerer Mails lädt die App von selbst. */
val ATTACHMENT_AGE_MS = 30.days.inWholeMilliseconds
