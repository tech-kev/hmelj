package com.hmelj.app.sync

import android.net.ConnectivityManager
import android.net.Network
import android.os.SystemClock
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.net.DeviceAnswer
import com.hmelj.app.data.net.DeviceRequest
import com.hmelj.app.data.net.EventReader
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.session.ServerLink
import com.hmelj.app.data.session.SessionStore
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import okhttp3.coroutines.executeAsync

/**
 * Hält die App aktuell, solange sie offen ist: gleicht einmal alles ab und hört dann auf der
 * Verbindung des Servers, für welche Konten es etwas gibt. Bricht sie ab, kommt sie von selbst
 * wieder, und der Server nennt gleich nach dem Verbinden den Stand jedes Kontos.
 */
class LiveConnection(
    private val db: HmeljDatabase,
    private val sessions: SessionStore,
    private val link: ServerLink,
    private val sync: MailSync,
    private val content: ContentLoader,
    private val connectivity: ConnectivityManager,
    private val deviceName: String,
    private val userAgent: String,
) {
    @Serializable
    private data class Changed(val account: String, val cursor: String)

    @Serializable
    private data class Refused(val code: String? = null)

    private val retryNow = Channel<Unit>(Channel.CONFLATED)

    /** „Jetzt abgleichen“: sofort neu versuchen, statt die Pause abzuwarten. */
    fun retry() {
        retryNow.trySend(Unit)
    }

    /** Läuft, bis der Aufrufer abbricht (App im Hintergrund). */
    suspend fun run() {
        // Nach dem Abmelden oder Ablaufen Ruhe, nach neuer Anmeldung von vorn.
        val server = sessions.session.map { it?.takeIf { session -> !session.expired }?.server }.distinctUntilChanged()
        // Im neuen Netz ist die alte Verbindung tot, auch wenn sie es selbst noch nicht gemerkt hat.
        combine(server, networks(), ::Pair).collectLatest { (address, network) ->
            if (address == null) return@collectLatest
            if (network == null) link.setReachable(false)
            stayConnected()
        }
    }

    private suspend fun stayConnected() = coroutineScope {
        val requests = Requests(this)
        var pause = FIRST_PAUSE_MS
        while (true) {
            val outcome = sync.syncAll()
            launch { content.loadRecent() }
            if (outcome <= SyncOutcome.NOT_READY || outcome == SyncOutcome.FAILED) {
                if (outcome != SyncOutcome.DONE) launch { delay(NOT_READY_MS); db.accounts().all().forEach { requests.sync(it.id) } }
                val since = SystemClock.elapsedRealtime()
                listen(requests)
                // Kommt sie gar nicht erst zustande (ein Proxy lässt sie nicht durch), wird seltener abgeglichen.
                if (SystemClock.elapsedRealtime() - since > STABLE_MS) pause = FIRST_PAUSE_MS
            }
            // Abgebrochen heißt oft nur: Netz gewechselt. Beim zweiten Mal länger warten.
            if (withTimeoutOrNull(pause) { retryNow.receive() } != null) pause = FIRST_PAUSE_MS else pause = (pause * 2).coerceAtMost(LONGEST_PAUSE_MS)
        }
    }

    /** Je Konto läuft ein Abgleich. Kommt dabei etwas dazu, folgt genau einer. */
    private inner class Requests(private val scope: CoroutineScope) {
        private val waiting = ConcurrentHashMap.newKeySet<String>()
        private val locks = ConcurrentHashMap<String, Mutex>()

        fun sync(accountId: String) {
            if (!waiting.add(accountId)) return
            scope.launch {
                val outcome = locks.getOrPut(accountId) { Mutex() }.withLock {
                    waiting -= accountId
                    // Ein Konto, das am Server gerade erst dazukam, bringt die Kontenliste mit.
                    if (db.accounts().everyone().none { it.id == accountId }) sync.syncAll() else sync.syncAccount(accountId)
                }
                if (outcome == SyncOutcome.DONE) content.loadRecent()
                if (outcome == SyncOutcome.NOT_READY) {
                    delay(NOT_READY_MS)
                    sync(accountId)
                }
            }
        }
    }

    /** Kehrt zurück, sobald die Verbindung endet. */
    private suspend fun listen(requests: Requests) {
        val client = link.client() ?: return
        val token = sessions.session.value?.deviceToken ?: register(client) ?: return
        val request = client.request("api/device/stream?since=").header("Authorization", "Bearer $token")
            .header("Accept", "text/event-stream").header("Accept-Encoding", "identity").build()
        // Der Server meldet sich alle 45 Sekunden. Bleibt das zweimal aus, ist die Verbindung tot.
        val http = client.http.newBuilder().readTimeout(110, TimeUnit.SECONDS).build()
        try {
            val call = http.newCall(request)
            call.executeAsync().use { response ->
                if (!response.isSuccessful) {
                    val code = if (response.code == 401) runCatching { ServerJson.decodeFromString(Refused.serializer(), response.body.string()).code }.getOrNull() else null
                    if (code == "device-revoked") sessions.update { it.copy(deviceToken = null) }
                    return
                }
                link.setReachable(true)
                coroutineScope {
                    // Lesen von der Leitung lässt sich nicht unterbrechen, nur die Leitung kappen.
                    val closer = launch {
                        try {
                            awaitCancellation()
                        } finally {
                            call.cancel()
                        }
                    }
                    runInterruptible(Dispatchers.IO) {
                        EventReader(response.body.source()).forEach { event, data -> if (event == "changed") onChanged(data, requests) }
                    }
                    closer.cancel()
                }
            }
        } catch (_: IOException) {
            // Ob der Server weg ist oder nur diese Verbindung, zeigt der Abgleich gleich danach.
        }
    }

    private fun onChanged(data: String, requests: Requests) {
        val changed = try {
            ServerJson.decodeFromString(Changed.serializer(), data)
        } catch (_: SerializationException) {
            return
        }
        // Den eigenen Stand vergleicht der Abgleich: Ohne Neues ist er eine einzige kleine Anfrage.
        requests.sync(changed.account)
    }

    private suspend fun register(client: ServerClient): String? {
        val install = sessions.session.value?.installId ?: return null
        val result = client.post("api/push/devices", DeviceRequest(install, deviceName, userAgent), DeviceRequest.serializer(), DeviceAnswer.serializer())
        val token = (result as? ServerResult.Success)?.value?.token?.ifEmpty { null } ?: return null
        sessions.update { it.copy(deviceToken = token) }
        return token
    }

    /** Das Netz, über das die App gerade geht. Null: keins. */
    private fun networks() = callbackFlow {
        trySend(connectivity.activeNetwork)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                trySend(network)
            }

            override fun onLost(network: Network) {
                trySend(null)
            }
        }
        connectivity.registerDefaultNetworkCallback(callback)
        awaitClose { connectivity.unregisterNetworkCallback(callback) }
    }.distinctUntilChanged()

    private companion object {
        const val FIRST_PAUSE_MS = 2_000L
        const val LONGEST_PAUSE_MS = 30_000L
        const val STABLE_MS = 30_000L
        const val NOT_READY_MS = 60_000L
    }
}
