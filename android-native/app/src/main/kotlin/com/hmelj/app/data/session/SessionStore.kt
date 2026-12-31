package com.hmelj.app.data.session

import android.content.Context
import androidx.core.content.edit
import com.hmelj.app.data.net.ServerJson
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl

@Serializable
data class Session(
    /** Adresse samt Unterpfad, endet auf `/`. */
    val server: String,
    val username: String,
    val cookies: List<String>,
    /** Kennung dieser Installation. Mit ihr ersetzt der Server die alte Anmeldung des Geräts. */
    val installId: String = UUID.randomUUID().toString(),
    /** Nur für die Verbindung `/api/device/stream`, öffnet keine Mails. */
    val deviceToken: String? = null,
    /** Der Server erkennt die Sitzung nicht mehr an. Alles Gespeicherte bleibt lesbar. */
    val expired: Boolean = false,
)

/**
 * Bei welchem Server die App als wer angemeldet ist. Liegt im privaten Speicher der App, den
 * keine Sicherung mitnimmt (data_extraction_rules.xml), und nie in der Datenbank.
 */
class SessionStore(context: Context) {
    private val prefs = context.getSharedPreferences("sitzung", Context.MODE_PRIVATE)
    private val state = MutableStateFlow(prefs.getString(KEY, null)?.let { runCatching { ServerJson.decodeFromString(Session.serializer(), it) }.getOrNull() })

    /** Null: nicht angemeldet. */
    val session: StateFlow<Session?> = state

    @Synchronized
    fun save(session: Session) {
        prefs.edit(commit = true) { putString(KEY, ServerJson.encodeToString(Session.serializer(), session)) }
        state.value = session
    }

    /** Ändert die Sitzung, solange noch dieselbe gilt. */
    @Synchronized
    fun update(change: (Session) -> Session) {
        val old = state.value ?: return
        val new = change(old)
        if (new != old) save(new)
    }

    private companion object {
        const val KEY = "sitzung"
    }
}

/** Merkt sich die Cookies eines Servers. [onChange] bekommt sie, sobald sich etwas ändert. */
class SessionCookies(private val server: HttpUrl, stored: List<String> = emptyList(), private val onChange: (List<String>) -> Unit = {}) : CookieJar {
    private val cookies = LinkedHashMap<String, Cookie>()

    init {
        stored.mapNotNull { Cookie.parse(server, it) }.forEach { cookies[it.name] = it }
    }

    @Synchronized
    fun all(): List<String> = cookies.values.map { it.toString() }

    @Synchronized
    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        cookies.values.removeAll { it.expiresAt < System.currentTimeMillis() }
        return cookies.values.filter { it.matches(url) }
    }

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        val now = synchronized(this) {
            for (cookie in cookies) this.cookies[cookie.name] = cookie
            all()
        }
        onChange(now)
    }
}
