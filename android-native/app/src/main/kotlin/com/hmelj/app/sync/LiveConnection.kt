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
import java.util.concurrent.atomic.AtomicInteger
import kotlin.random.Random
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import okhttp3.Call
import okhttp3.Request
import okhttp3.coroutines.executeAsync

/** Was die Verbindung außer den Änderungen noch bringt: Benachrichtigungen und die Zahl der ungelesenen Mails. */
interface DeviceEvents {
    /** Ab welcher Benachrichtigung der Server nachreichen soll. Null: Ältere will niemand mehr. */
    val since: Long?

    /** Etwas kam an. Der Prozessor darf nicht einschlafen, bevor es verarbeitet ist und ebenso oft [mayRest] kam. */
    fun stayAwake()

    fun mayRest()

    suspend fun handle(event: String, id: Long, data: JsonObject)
}

/** Warum die Verbindung stehen soll. */
enum class LiveReason {
    /** Die App ist zu sehen. */
    VISIBLE,

    /** Der Dienst für Benachrichtigungen läuft. */
    NOTIFICATIONS,
}

/**
 * Hält die App aktuell: eine einzige Verbindung zum Server, über die er sagt, für welche
 * Konten es etwas gibt und was zu melden ist. Sie steht, solange es einen [LiveReason] gibt,
 * und kommt nach jedem Abbruch von selbst wieder. Gleich nach dem Verbinden nennt der Server
 * den Stand jedes Kontos, dazwischen geht deshalb nichts verloren.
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
    private val events: DeviceEvents,
) {
    @Serializable
    private data class Changed(val account: String, val cursor: String)

    @Serializable
    private data class Refused(val code: String? = null)

    private class Event(val name: String, val id: Long, val data: String)

    private val reasons = MutableStateFlow(emptySet<LiveReason>())
    private val visible = reasons.map { LiveReason.VISIBLE in it }.distinctUntilChanged()
    private val isVisible get() = LiveReason.VISIBLE in reasons.value
    private val kicks = MutableStateFlow(0)
    private val established = MutableStateFlow(false)

    /** Der Server ist gerade zu hören. */
    val connected: StateFlow<Boolean> = established

    @Volatile
    private var lastHeard = 0L

    @Volatile
    private var stream: Call? = null

    fun hold(reason: LiveReason) = reasons.update { it + reason }

    fun release(reason: LiveReason) = reasons.update { it - reason }

    /** „Jetzt abgleichen“: sofort neu versuchen, statt die Pause abzuwarten. */
    fun retry() = kicks.update { it + 1 }

    /** Prüft, ob die Verbindung noch lebt, und baut sonst eine neue auf. Im Schlaf des Handys läuft ihre eigene Zeitgrenze nicht weiter. */
    fun check(): Boolean {
        if (established.value && SystemClock.elapsedRealtime() - lastHeard < ALIVE_MS) return true
        stream?.cancel()
        retry()
        return false
    }

    /** Läuft, solange der Prozess lebt. */
    suspend fun run() = reasons.map { it.isNotEmpty() }.distinctUntilChanged().collectLatest { wanted ->
        if (!wanted) return@collectLatest
        // Nach dem Abmelden Ruhe, nach neuer Anmeldung von vorn. Mit abgelaufener Sitzung kommen Benachrichtigungen weiter.
        val login = sessions.session.map { session -> session?.let { it.server to it.expired } }.distinctUntilChanged()
        // Im neuen Netz ist die alte Verbindung tot, auch wenn sie es selbst noch nicht gemerkt hat.
        combine(login, networks(), ::Pair).collectLatest { (login, network) ->
            if (login == null || (login.second && sessions.session.value?.deviceToken == null)) return@collectLatest
            if (network == null) {
                link.setReachable(false)
                // Im Hintergrund lohnt kein Versuch, bis wieder ein Netz da ist.
                if (!isVisible) visible.first { it }
            }
            stayConnected()
        }
    }

    private suspend fun stayConnected() = coroutineScope {
        val requests = Requests(this)
        // Kam die App nach vorn, soll sie gleich alles wissen, auch was der Server nicht von selbst sagt.
        // UNDISPATCHED: Sonst ginge verloren, was sich bis zum ersten Blick auf isVisible ändert. Auch mitten im Verbinden zählt es.
        launch(start = CoroutineStart.UNDISPATCHED) {
            visible.drop(1).collect { shown ->
                if (!shown) return@collect
                requests.syncAll()
                if (!established.value) retry()
            }
        }
        launch { visible.collectLatest { if (it) watchSettings(requests) } }
        var pause = FIRST_PAUSE_MS
        while (true) {
            if (isVisible) requests.syncAll()
            val since = SystemClock.elapsedRealtime()
            try {
                listen(requests)
            } finally {
                established.value = false
            }
            // Kommt sie gar nicht erst zustande (ein Proxy lässt sie nicht durch), wird seltener versucht.
            if (SystemClock.elapsedRealtime() - since > STABLE_MS) pause = FIRST_PAUSE_MS
            // Etwas Zufall, damit nach einem Neustart des Servers nicht alle Geräte zugleich kommen.
            if (kicked((pause * Random.nextDouble(.8, 1.2)).toLong())) pause = FIRST_PAUSE_MS
            // Abgebrochen heißt oft nur: Netz gewechselt. Beim zweiten Mal länger warten.
            else pause = (pause * 2).coerceAtMost(if (isVisible) LONGEST_PAUSE_MS else LONGEST_HIDDEN_PAUSE_MS)
        }
    }

    /** Wartet. Wahr, wenn es vorher weitergehen soll. */
    private suspend fun kicked(millis: Long): Boolean {
        val now = kicks.value
        return withTimeoutOrNull(millis) { kicks.first { it != now } } != null
    }

    /** Je Konto läuft ein Abgleich. Kommt dabei etwas dazu, folgt genau einer. */
    private inner class Requests(private val scope: CoroutineScope) {
        private val waiting = ConcurrentHashMap.newKeySet<String>()
        private val locks = ConcurrentHashMap<String, Mutex>()
        private val whole = Mutex()

        /** Alles, auch Konten und Einstellungen. */
        fun syncAll() {
            scope.launch {
                if (!whole.tryLock()) return@launch
                val outcome = try {
                    sync.syncAll()
                } finally {
                    whole.unlock()
                }
                if (outcome == SyncOutcome.OFFLINE || outcome == SyncOutcome.SIGNED_OUT) return@launch
                load()
                if (outcome == SyncOutcome.DONE || outcome == SyncOutcome.UNSUPPORTED) return@launch
                delay(NOT_READY_MS)
                db.accounts().all().forEach { sync(it.id) }
            }
        }

        fun sync(accountId: String, failures: Int = 0) {
            if (!waiting.add(accountId)) return
            // UNDISPATCHED: Die Sperre des Ereignisses, das hierher führte, endet gleich.
            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                // Beim Warten auf den nächsten Versuch darf das Handy schlafen.
                val outcome = awake {
                    locks.getOrPut(accountId) { Mutex() }.withLock {
                        waiting -= accountId
                        // Ein Konto, das am Server gerade erst dazukam, bringt die Kontenliste mit.
                        if (db.accounts().everyone().none { it.id == accountId }) sync.syncAll() else sync.syncAccount(accountId)
                    }.also { if (it == SyncOutcome.DONE) load() }
                }
                when (outcome) {
                    SyncOutcome.DONE, SyncOutcome.SIGNED_OUT, SyncOutcome.UNSUPPORTED, SyncOutcome.GONE -> Unit
                    // Der Server sagt es nicht noch einmal. Ohne neuen Versuch käme die Mail erst mit dem nächsten Ereignis.
                    else -> {
                        delay(if (outcome == SyncOutcome.NOT_READY) NOT_READY_MS else (FIRST_PAUSE_MS shl failures.coerceAtMost(7)))
                        sync(accountId, failures + 1)
                    }
                }
            }
        }

        private suspend fun <T> awake(block: suspend () -> T): T {
            events.stayAwake()
            return try {
                block()
            } finally {
                events.mayRest()
            }
        }

        private suspend fun load() {
            if (content.loadRecent() == LoadOutcome.STALE) db.accounts().all().forEach { sync(it.id) }
        }
    }

    /** Kehrt zurück, sobald die Verbindung endet. */
    private suspend fun listen(requests: Requests) {
        val token = sessions.session.value?.deviceToken ?: link.client()?.let { register(it) } ?: return
        val client = link.deviceClient() ?: return
        val request = client.request("api/device/stream?since=${events.since ?: ""}").header("Authorization", "Bearer $token")
        // Der Server meldet sich alle 45 Sekunden. Bleibt das zweimal aus, ist die Verbindung tot.
        val refused = client.listen(request, onOpen = { established.value = true; link.setReachable(true) }) { name, id, data ->
            when (name) {
                "changed" -> onChanged(data, requests)
                else -> (parse(data) as? JsonObject)?.let { events.handle(name, id, it) }
            }
        }
        val code = refused?.takeIf { it.first == 401 }?.second?.let { body -> runCatching { ServerJson.decodeFromString(Refused.serializer(), body).code }.getOrNull() }
        if (code == "device-revoked") sessions.update { if (it.deviceToken == token) it.copy(deviceToken = null) else it }
    }

    /** Was nicht im Protokoll der Konten steht: geänderte Einstellungen, neue und entfernte Konten. */
    private suspend fun watchSettings(requests: Requests) {
        while (true) {
            link.client()?.let { client ->
                client.listen(client.request("api/events"), onOpen = {}) { name, _, _ -> if (name == "settings-changed" || name == "accounts-changed") requests.syncAll() }
            }
            delay(LONGEST_PAUSE_MS)
        }
    }

    /** Liest Ereignisse, bis die Verbindung endet. Bei einer Ablehnung kommen Status und Text zurück. */
    private suspend fun ServerClient.listen(request: Request.Builder, onOpen: () -> Unit, handle: suspend (name: String, id: Long, data: String) -> Unit): Pair<Int, String>? {
        val http = http.newBuilder().readTimeout(110, TimeUnit.SECONDS).build()
        val call = http.newCall(request.header("Accept", "text/event-stream").header("Accept-Encoding", "identity").build())
        val main = request.build().url.encodedPath.endsWith("device/stream")
        if (main) stream = call
        try {
            call.executeAsync().use { response ->
                if (!response.isSuccessful) return response.code to withContext(Dispatchers.IO) { response.body.string() }
                if (main) lastHeard = SystemClock.elapsedRealtime()
                onOpen()
                coroutineScope {
                    // Lesen von der Leitung lässt sich nicht unterbrechen, nur die Leitung kappen.
                    val closer = launch {
                        try {
                            awaitCancellation()
                        } finally {
                            call.cancel()
                        }
                    }
                    val queue = Channel<Event>(Channel.UNLIMITED)
                    val unfinished = AtomicInteger()
                    val worker = launch {
                        for (event in queue) {
                            handle(event.name, event.id, event.data)
                            if (main) {
                                unfinished.decrementAndGet()
                                events.mayRest()
                            }
                        }
                    }
                    try {
                        runInterruptible(Dispatchers.IO) {
                            EventReader(response.body.source()) { if (main) lastHeard = SystemClock.elapsedRealtime() }.forEach { name, id, data ->
                                if (main) {
                                    unfinished.incrementAndGet()
                                    events.stayAwake()
                                }
                                queue.trySend(Event(name, id, data))
                            }
                        }
                    } finally {
                        closer.cancel()
                        queue.close()
                    }
                    // Was noch ankam, wird fertig verarbeitet.
                    try {
                        worker.join()
                    } finally {
                        repeat(unfinished.getAndSet(0)) { events.mayRest() }
                    }
                }
            }
        } catch (_: IOException) {
            // Ob der Server weg ist oder nur diese Verbindung, zeigt der nächste Versuch.
        }
        return null
    }

    private fun parse(data: String) = try {
        ServerJson.parseToJsonElement(data)
    } catch (_: SerializationException) {
        null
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
        const val LONGEST_HIDDEN_PAUSE_MS = 300_000L
        const val STABLE_MS = 30_000L

        /** Zwei Lebenszeichen des Servers. */
        const val ALIVE_MS = 100_000L
        const val NOT_READY_MS = 60_000L
    }
}
