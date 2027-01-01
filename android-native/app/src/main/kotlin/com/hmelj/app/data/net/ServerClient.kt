package com.hmelj.app.data.net

import java.io.File
import java.io.IOException
import java.io.Reader
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.coroutines.executeAsync

/** Antwort des Servers. Kein Netz ist ein gewöhnliches Ergebnis, keine Ausnahme. */
sealed interface ServerResult<out T> {
    data class Success<T>(val value: T) : ServerResult<T>

    sealed interface Failure : ServerResult<Nothing>

    /** Nicht erreichbar, zu langsam oder nur ein Proxy davor. Später noch einmal, nichts verändern. */
    data object Offline : Failure

    /** Die Sitzung gilt nicht mehr. Der Nutzer muss sich neu anmelden. */
    data object SignedOut : Failure

    /** Der Server hat abgelehnt. Nur auf [code] („resync“, „account-gone“) darf etwas folgen,
     *  das Daten verändert: Eine 404 ohne ihn kann auch von einem Proxy kommen. */
    data class Rejected(
        val status: Int, val code: String?, val reason: String?,
        /** Sekunden, nach denen ein neuer Versuch erlaubt ist. */
        val retryAfter: Long? = null,
    ) : Failure {
        /** Die ganze Antwort, zum Beispiel mit `draftFate` oder `attachment`. Zählt beim Vergleichen nicht mit. */
        var details: JsonObject = JsonObject(emptyMap())
            internal set
    }
}

@Serializable
private data class ErrorBody(val code: String? = null, val reason: String? = null, val retryAfter: Long? = null)

val ServerJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    // Sonst fehlen Angaben mit Vorgabewert in der Anfrage, zum Beispiel `neutral`.
    encodeDefaults = true
    coerceInputValues = true
}

/** Das Handy konnte eine Antwort nicht ablegen, meist weil es voll ist. */
class PhoneStorageException(cause: IOException) : Exception(cause)

/** Für Teile einer Adresse, auch mit `/` und Umlauten in Ordnernamen. */
fun encodePath(part: String): String = URLEncoder.encode(part, "UTF-8").replace("+", "%20")

/**
 * Spricht mit dem hmelj-Server. Nur Anmeldung und Abgleich benutzen ihn, die Oberfläche liest
 * ausschließlich aus der Datenbank.
 */
class ServerClient private constructor(val base: HttpUrl, cookies: CookieJar, private val onResult: (ServerResult<*>) -> Unit, private val exact: Boolean, shared: OkHttpClient?) {
    constructor(base: HttpUrl, cookies: CookieJar = CookieJar.NO_COOKIES, onResult: (ServerResult<*>) -> Unit = {}) : this(base, cookies, onResult, exact = false, shared = null)

    /**
     * Derselbe Zugang, aber auch ein Fehler 500 ist eine Ablehnung, solange er vom Server selbst kommt.
     * Für Wege, auf denen eine einzelne Mail nie alle anderen aufhalten darf.
     */
    fun exact() = ServerClient(base, CookieJar.NO_COOKIES, onResult, exact = true, shared = http)

    internal val http = shared ?: OkHttpClient.Builder()
        .cookieJar(cookies)
        .connectTimeout(10, TimeUnit.SECONDS)
        // Inhalte sammelt der Server bis zu 15 Sekunden, und seine Platte ist manchmal langsam.
        .readTimeout(45, TimeUnit.SECONDS)
        // Eine Weiterleitung führt zur Anmeldeseite eines Proxys, nie zu Daten.
        .followRedirects(false)
        .build()

    /**
     * [path] ohne führenden Schrägstrich, zum Beispiel `api/accounts`.
     * @param telling Ob ein Ausbleiben der Antwort heißt, dass der Server weg ist. Sonst klärt das der Aufrufer.
     */
    suspend fun <T> get(path: String, type: KSerializer<T>, telling: Boolean = !exact): ServerResult<T> = call(request(path).build(), telling = telling) { decode(it, type) }

    suspend fun <T, B> post(path: String, body: B, bodyType: KSerializer<B>, type: KSerializer<T>, telling: Boolean = !exact): ServerResult<T> =
        call(request(path).post(ServerJson.encodeToString(bodyType, body).toRequestBody(JSON_TYPE)).build(), telling = telling) { decode(it, type) }

    suspend fun <T, B> put(path: String, body: B, bodyType: KSerializer<B>, type: KSerializer<T>): ServerResult<T> =
        call(request(path).put(ServerJson.encodeToString(bodyType, body).toRequestBody(JSON_TYPE)).build()) { decode(it, type) }

    suspend fun <T> patch(path: String, body: JsonObject, type: KSerializer<T>): ServerResult<T> =
        call(request(path).patch(body.toString().toRequestBody(JSON_TYPE)).build()) { decode(it, type) }

    suspend fun <T> delete(path: String, type: KSerializer<T>): ServerResult<T> = call(request(path).delete().build()) { decode(it, type) }

    /** Löscht, ohne dass es auf die Antwort ankommt. Wahr, sobald es eine endgültige gibt: Ein älterer Server kennt die Adresse nicht und schickt eine HTML-Seite. */
    suspend fun tell(path: String): Boolean = withContext(Dispatchers.IO) {
        try {
            http.newCall(request(path).delete().build()).executeAsync().use { it.isSuccessful || it.code in 400..499 && it.code != 401 && it.code != 429 }
        } catch (_: IOException) {
            false
        }
    }

    /**
     * Wie [delete], die Antwort geht ungelesen nach [target]: Darin können große Dateien stecken.
     * @throws PhoneStorageException Sie ließ sich nicht ablegen. Mit der Verbindung hat das nichts zu tun.
     */
    suspend fun deleteTo(path: String, target: File): ServerResult<Unit> = call(request(path).delete().build()) { response ->
        onPhone { target.outputStream() }.use { out ->
            val source = response.body.byteStream()
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = source.read(buffer)
                if (count < 0) break
                onPhone { out.write(buffer, 0, count) }
            }
        }
    }

    /** Wie [deleteTo], aber ohne sie abzulegen. [read] liest, so weit es will. */
    suspend fun <T> deleteReading(path: String, read: (Reader) -> T): ServerResult<T> = call(request(path).delete().build()) { read(it.body.charStream()) }

    private inline fun <T> onPhone(write: () -> T): T = try {
        write()
    } catch (e: IOException) {
        throw PhoneStorageException(e)
    }

    /**
     * Schickt eine geschriebene Mail oder einen Entwurf. Der Server holt Anhänge, auf die nur
     * verwiesen wird, erst vom Mailserver, bevor er antwortet. Das dauert manchmal Minuten.
     */
    suspend fun <T> postMail(path: String, body: RequestBody, type: KSerializer<T>): ServerResult<T> =
        call(request(path).post(body).build(), patient) { decode(it, type) }

    /**
     * Für Anfragen, die etwas verschicken und sich nicht gefahrlos wiederholen lassen. Auch ein Fehler 500
     * ist hier eine Antwort, solange er vom Server selbst kommt: Er ist fertig und tut nichts mehr.
     */
    suspend fun <T> once(path: String, body: JsonObject, type: KSerializer<T>): ServerResult<T> =
        exchange(patient.newCall(request(path).post(body.toString().toRequestBody(JSON_TYPE)).build()), ended = true) { decode(it, type) }.also(onResult)

    private val patient by lazy { http.newBuilder().readTimeout(5, TimeUnit.MINUTES).writeTimeout(60, TimeUnit.SECONDS).retryOnConnectionFailure(false).build() }

    /** Lädt eine Datei nach [target]. Bricht es ab, bleibt höchstens ein Rest, der überschrieben wird. */
    suspend fun download(path: String, target: File, onBytes: (Long) -> Unit = {}): ServerResult<Unit> = call(request(path).build()) { response ->
        target.outputStream().use { out ->
            val source = response.body.byteStream()
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val count = source.read(buffer)
                if (count < 0) break
                out.write(buffer, 0, count)
                total += count
                onBytes(total)
            }
        }
    }

    /**
     * Eine Antwort, die in Zeilen kommt: [onPart] bekommt jeden Zwischenstand, zurück kommt der letzte
     * Stand. Endet die Coroutine, legt die App auf, und der Server hört auf zu arbeiten.
     */
    suspend fun stream(path: String, onPart: (JsonObject) -> Unit): ServerResult<JsonObject> = coroutineScope {
        val call = http.newCall(request(path).build())
        val work = async {
            exchange(call) { response ->
                var last: JsonObject? = null
                val source = response.body.source()
                while (true) {
                    val line = source.readUtf8Line() ?: break
                    if (line.isBlank()) continue
                    val part = ServerJson.decodeFromString(JsonObject.serializer(), line)
                    if ((part["partial"] as? JsonPrimitive)?.booleanOrNull == true) onPart(part) else last = part
                }
                last ?: throw IOException("Mittendrin abgerissen")
            }
        }
        val result = try {
            work.await()
        } catch (e: CancellationException) {
            call.cancel()
            throw e
        }
        // Hat die Antwort schon begonnen, steht ein Fehler in ihrer letzten Zeile.
        val last = (result as? ServerResult.Success)?.value
        val status = (last?.get("status") as? JsonPrimitive)?.intOrNull
        val told = if (status != null && status >= 400) ServerResult.Rejected(status, (last["code"] as? JsonPrimitive)?.content, null).also { it.details = last } else result
        told.also(onResult)
    }

    /** Mit dem Schlüssel des Geräts statt der Sitzung. Eine Ablehnung sagt deshalb nichts über die Sitzung. */
    suspend fun <T> getAsDevice(path: String, token: String, type: KSerializer<T>): ServerResult<T> =
        exchange(http.newCall(request(path).header("Authorization", "Bearer $token").build())) { decode(it, type) }

    suspend fun postAsDevice(path: String, token: String, body: JsonObject): ServerResult<Unit> =
        exchange(http.newCall(request(path).header("Authorization", "Bearer $token").post(body.toString().toRequestBody(JSON_TYPE)).build())) { }

    /** Meldet das Gerät ab. Dafür gilt sein eigener Schlüssel, nicht die Sitzung. */
    suspend fun forgetDevice(token: String): ServerResult<Unit> =
        call(request("api/device").header("Authorization", "Bearer $token").delete().build()) { }

    internal fun request(path: String): Request.Builder = Request.Builder().url(requireNotNull(base.resolve(path)) { "Ungültiger Pfad" })

    private fun <T> decode(response: Response, type: KSerializer<T>): T = ServerJson.decodeFromString(type, response.body.string())

    private suspend fun <T> call(request: Request, over: OkHttpClient = http, telling: Boolean = !exact, read: (Response) -> T): ServerResult<T> =
        exchange(over.newCall(request), read = read).also { if (telling || it != ServerResult.Offline) onResult(it) }

    private suspend fun <T> exchange(call: Call, ended: Boolean = false, read: (Response) -> T): ServerResult<T> = withContext(Dispatchers.IO) {
        try {
            call.executeAsync().use { response ->
                when {
                    response.code == 401 -> ServerResult.SignedOut
                    // Die Anmeldeseite eines fremden WLANs oder eines Proxys. Über die Sitzung sagt sie nichts.
                    response.isRedirect -> ServerResult.Offline
                    response.isSuccessful -> ServerResult.Success(read(response))
                    else -> {
                        val details = try {
                            decode(response, JsonObject.serializer())
                        } catch (e: SerializationException) {
                            // Zu groß ist zu groß, auch wenn es ein Proxy davor sagt. Warten hilft da nicht.
                            if (response.code == 413) JsonObject(emptyMap()) else throw e
                        }
                        val error = ServerJson.decodeFromJsonElement(ErrorBody.serializer(), details)
                        if (response.code >= 500 && error.code == null && !((ended || exact) && "error" in details)) ServerResult.Offline
                        else ServerResult.Rejected(response.code, error.code, error.reason, error.retryAfter).also { it.details = details }
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: SerializationException) {
            // Kein JSON kommt nie vom Server selbst.
            ServerResult.Offline
        } catch (_: IOException) {
            ServerResult.Offline
        }
    }

    private companion object {
        val JSON_TYPE = "application/json".toMediaType()
    }
}
