package com.hmelj.app

import org.json.JSONObject
import java.io.BufferedReader
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** The server answered, but not with what was asked for. `revoked`: it says itself
 *  that it does not know this device any more — a bare 401 may as well come from a
 *  proxy in front of it, and is no reason to throw the credential away. */
class PushHttpException(val code: Int, val revoked: Boolean) : IOException("HTTP $code")

/**
 * The device's side of server/pushDevices.js, over plain HttpURLConnection.
 * Everything here blocks and belongs on a background thread.
 */
object PushClient {
    private const val CONNECT_TIMEOUT_MS = 20_000
    private const val ANSWER_TIMEOUT_MS = 20_000

    /** The server says something at least every 45 seconds (PING_MS there). Two of
     *  those missing means the connection is dead, however open it looks. */
    private const val SILENCE_TIMEOUT_MS = 110_000

    private fun open(origin: String, token: String, path: String, method: String): HttpURLConnection =
        (URL(origin + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = ANSWER_TIMEOUT_MS
            useCaches = false
            // A redirect to another address would take the credential along.
            instanceFollowRedirects = false
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Accept-Encoding", "identity") // compressed, a stream arrives in lumps
            setRequestProperty("User-Agent", "HmeljApp/${BuildConfig.VERSION_NAME} (Android)")
        }

    private fun check(conn: HttpURLConnection) {
        val code = conn.responseCode
        if (code in 200..299) return
        val body = try { conn.errorStream?.bufferedReader()?.use { it.readText().take(2000) } } catch (e: IOException) { null }
        val revoked = code == 401 && try { JSONObject(body ?: "").optString("code") == "device-revoked" } catch (e: Exception) { false }
        throw PushHttpException(code, revoked)
    }

    /**
     * Holds the connection until it ends (returns) or breaks (throws). `opened` gets
     * the connection as soon as it exists, so that it can be cut from outside;
     * `alive` runs whenever anything at all arrives.
     */
    fun stream(
        origin: String,
        token: String,
        since: Long,
        opened: (HttpURLConnection) -> Unit,
        connected: () -> Unit,
        alive: () -> Unit,
        event: (name: String, id: Long, data: JSONObject) -> Unit,
    ) {
        val conn = open(origin, token, "/api/device/stream?since=$since", "GET")
        opened(conn)
        try {
            // Now, not once the answer is there: a timeout set on an open connection
            // no longer reaches its socket, and the pings are further apart than the
            // timeout for an ordinary answer.
            conn.readTimeout = SILENCE_TIMEOUT_MS
            conn.setRequestProperty("Accept", "text/event-stream")
            check(conn)
            // A login page of a proxy is a 200 as well.
            if (conn.contentType?.startsWith("text/event-stream") != true) throw IOException("Unexpected answer (${conn.contentType})")
            connected()
            conn.inputStream.bufferedReader().use { readEvents(it, alive, event) }
        } finally {
            conn.disconnect()
        }
    }

    private fun readEvents(input: BufferedReader, alive: () -> Unit, event: (String, Long, JSONObject) -> Unit) {
        var name = ""
        var id = 0L
        val data = StringBuilder()
        while (true) {
            val line = input.readLine() ?: return
            alive()
            when {
                line.isEmpty() -> {
                    if (data.isNotEmpty()) {
                        val json = try { JSONObject(data.toString()) } catch (e: Exception) { null }
                        if (json != null) event(name, id, json)
                    }
                    name = ""; id = 0L; data.setLength(0)
                }
                line.startsWith(":") -> Unit // a ping
                line.startsWith("event:") -> name = line.substring(6).trim()
                line.startsWith("id:") -> id = line.substring(3).trim().toLongOrNull() ?: 0L
                line.startsWith("data:") -> data.append(line.substring(5).trim())
            }
        }
    }

    /** What was missed since `since`: {cursor, unreadTotal, events:[{seq, payload}]}. */
    fun pull(origin: String, token: String, since: Long): JSONObject {
        val conn = open(origin, token, "/api/device/pull?since=$since", "GET")
        try {
            check(conn)
            return try {
                JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            } catch (e: org.json.JSONException) { throw IOException("Unexpected answer", e) }
        } finally { conn.disconnect() }
    }

    /** Tells the server that a notification is on the screen — which one only for a test. */
    fun ack(origin: String, token: String, testId: String?) {
        val conn = open(origin, token, "/api/device/ack", "POST")
        try {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(JSONObject().put("testId", testId ?: "").toString().toByteArray()) }
            check(conn)
        } finally { conn.disconnect() }
    }

    /** Takes this device off the server's list. */
    fun revoke(origin: String, token: String) {
        val conn = open(origin, token, "/api/device", "DELETE")
        try { check(conn) } finally { conn.disconnect() }
    }
}
