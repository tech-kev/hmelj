package com.hmelj.app.data.session

import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import okhttp3.HttpUrl.Companion.toHttpUrl

/** Der Zugang des Abgleichs zum Server der geltenden Sitzung, und was er zuletzt über ihn weiß. */
class ServerLink(private val sessions: SessionStore) {
    private val offline = MutableStateFlow<Long?>(null)
    private var current: Pair<String, ServerClient>? = null

    /** Seit wann der Server nicht antwortet. Null: Er hat zuletzt geantwortet, oder niemand hat gefragt. */
    val offlineSince: StateFlow<Long?> = offline

    /** Null ohne geltende Sitzung. */
    @Synchronized
    fun client(): ServerClient? {
        val session = sessions.session.value?.takeIf { !it.expired } ?: return null
        current?.let { (server, client) -> if (server == session.server) return client }
        val base = session.server.toHttpUrl()
        val cookies = SessionCookies(base, session.cookies) { now -> sessions.update { it.copy(cookies = now) } }
        lateinit var client: ServerClient
        client = ServerClient(base, cookies) { report(client, it) }
        current = session.server to client
        return client
    }

    /** Für Wege, die nur den Schlüssel des Geräts kennen. Geht auch mit abgelaufener Sitzung und verrät deren Cookies nicht. */
    fun deviceClient(): ServerClient? = sessions.session.value?.let { ServerClient(it.server.toHttpUrl()) }

    /** Nach einer neuen Anmeldung gelten andere Cookies. */
    @Synchronized
    fun reset() {
        current = null
        offline.value = null
    }

    /** Fragt jetzt nach, ob der Server antwortet. */
    suspend fun ask(): Boolean = withTimeoutOrNull(ASK_MS) { client()?.get("api/accounts", JsonElement.serializer()) != ServerResult.Offline } ?: false

    fun setReachable(reachable: Boolean) {
        if (reachable) offline.value = null else offline.compareAndSet(null, System.currentTimeMillis())
    }

    private fun report(client: ServerClient, result: ServerResult<*>) {
        // Eine späte Antwort auf eine alte Sitzung sagt nichts über die neue.
        if (synchronized(this) { current?.second !== client }) return
        setReachable(result != ServerResult.Offline)
        if (result == ServerResult.SignedOut) {
            sessions.update { it.copy(expired = true) }
            reset()
        }
    }

    private companion object {
        /** Länger wartet niemand auf die Antwort zu einem Knopf. */
        const val ASK_MS = 8_000L
    }
}
