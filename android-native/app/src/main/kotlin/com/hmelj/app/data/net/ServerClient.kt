package com.hmelj.app.data.net

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.coroutines.executeAsync

/** Antwort des Servers. Kein Netz ist ein gewöhnliches Ergebnis, keine Ausnahme. */
sealed interface ServerResult<out T> {
    data class Success<T>(val value: T) : ServerResult<T>

    /** Nicht erreichbar, zu langsam oder nur ein Proxy davor. Später noch einmal, nichts verändern. */
    data object Offline : ServerResult<Nothing>

    /** Die Sitzung gilt nicht mehr. Der Nutzer muss sich neu anmelden. */
    data object SignedOut : ServerResult<Nothing>

    /** Der Server hat abgelehnt. Nur auf [code] („resync“, „account-gone“) darf etwas folgen,
     *  das Daten verändert: Eine 404 ohne ihn kann auch von einem Proxy kommen. */
    data class Rejected(val status: Int, val code: String?, val reason: String?) : ServerResult<Nothing>
}

@Serializable
private data class ErrorBody(val code: String? = null, val reason: String? = null)

/**
 * Spricht mit dem hmelj-Server. Nur der Abgleich benutzt ihn, die Oberfläche liest
 * ausschließlich aus der Datenbank.
 */
class ServerClient(private val base: HttpUrl, cookies: CookieJar = CookieJar.NO_COOKIES) {
    private val http = OkHttpClient.Builder()
        .cookieJar(cookies)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        // Eine Weiterleitung führt zur Anmeldeseite eines Proxys, nie zu Daten.
        .followRedirects(false)
        .build()
    private val json = Json { ignoreUnknownKeys = true }

    /** [path] ohne führenden Schrägstrich, zum Beispiel `api/accounts`. */
    suspend fun <T> get(path: String, type: KSerializer<T>): ServerResult<T> = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(requireNotNull(base.resolve(path)) { "Ungültiger Pfad" }).build()
        try {
            http.newCall(request).executeAsync().use { response ->
                when {
                    response.code == 401 || response.isRedirect -> ServerResult.SignedOut
                    response.isSuccessful -> ServerResult.Success(json.decodeFromString(type, response.body.string()))
                    else -> {
                        val error = json.decodeFromString(ErrorBody.serializer(), response.body.string())
                        if (response.code >= 500 && error.code == null) ServerResult.Offline
                        else ServerResult.Rejected(response.code, error.code, error.reason)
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
}
