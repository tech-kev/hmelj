package com.hmelj.app.ui.list

import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.db.OutboxCount
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.data.session.DownloadChoice
import com.hmelj.app.data.storage.OfflineStatus
import com.hmelj.app.sync.MailSync
import com.hmelj.app.sync.SyncError
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.transformLatest

/** Wie es um die Verbindung zum Server steht, für Zustandszeile und Hinweise über der Liste. */
data class SyncStatus(
    /** Der Server antwortet seit mindestens fünf Sekunden nicht. */
    val offline: Boolean = false,
    val expired: Boolean = false,
    /** Server zu alt oder ohne Zwischenspeicher. */
    val unsupported: Boolean = false,
    /** Aktionen im Postausgang. */
    val waiting: Int = 0,
    /** Darunter endgültig gescheiterte. */
    val failed: Int = 0,
    val full: Boolean = false,
    /** Die Frage „Alle Mails aufs Handy laden?“ steht an, mit den Zahlen dazu. */
    val question: OfflineStatus? = null,
    /** Konten, deren Mailserver die Anmeldung ablehnt. */
    val rejected: Set<String> = emptySet(),
)

@OptIn(ExperimentalCoroutinesApi::class)
fun syncStatus(app: HmeljApplication): Flow<SyncStatus> {
    val offline = app.link.offlineSince.transformLatest { since ->
        if (since != null) delay(since + OFFLINE_AFTER_MS - System.currentTimeMillis())
        emit(since != null)
    }
    val syncs = app.database.accounts().observeSync()
    // Erst fragen, wenn alle Zeilen da sind: Vorher wären Zahl und Größe geraten.
    val complete = syncs.map { states -> states.isNotEmpty() && states.all { it.cursor != null } }.distinctUntilChanged()
    val question = combine(app.prefs.download, complete) { choice, ready -> choice == DownloadChoice.ASK && ready }.distinctUntilChanged()
        .flatMapLatest { ask -> if (ask) app.offline.observe().map { status -> status.takeIf { it.missing > 0 } } else flowOf(null) }
    // Meist ist eine Aktion sofort durch. Erst wenn sie liegen bleibt, steht sie in der Zustandszeile.
    val waiting = openCount(app).transformLatest { open ->
        val oldest = open.oldest
        if (oldest == null) return@transformLatest emit(0)
        val wait = oldest + WAITING_AFTER_MS - System.currentTimeMillis()
        if (wait > 0) delay(wait)
        emit(open.count)
    }.onStart { emit(0) }.distinctUntilChanged()
    return combine(
        combine(offline, app.sessions.session, syncs) { away, session, states ->
            SyncStatus(offline = away, expired = session?.expired == true, unsupported = states.any { it.error == SyncError.UNSUPPORTED })
        }.combine(app.loginPauses.observe()) { status, rejected -> status.copy(rejected = rejected) }
            .combine(app.database.outbox().observeFailed()) { status, failed -> status.copy(failed = failed) },
        waiting, app.prefs.download, app.sync.storageFull, question,
    ) { status, waiting, download, noSpace, asked -> status.copy(waiting = waiting, full = download == DownloadChoice.FULL || noSpace, question = asked) }
}

/** Alles im Postausgang, was auf den Server wartet: Aktionen und Mails. */
fun openCount(app: HmeljApplication): Flow<OutboxCount> = combine(app.database.outbox().observeWaiting(), app.database.drafts().observeWaiting()) { actions, mails ->
    OutboxCount(actions.count + mails.count, listOfNotNull(actions.oldest, mails.oldest).minOrNull())
}

/** Die Einstellungen am Server. Null: noch nie geholt. */
fun serverSettings(app: HmeljApplication): Flow<ServerSettings?> = app.database.accounts().observeDocument(MailSync.SETTINGS)
    .map { json -> json?.let { ServerJson.decodeFromString(ServerSettings.serializer(), it) } }
    .distinctUntilChanged()

private const val OFFLINE_AFTER_MS = 5_000L
private const val WAITING_AFTER_MS = 10_000L
