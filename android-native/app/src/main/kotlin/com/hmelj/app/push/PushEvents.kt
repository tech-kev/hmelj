package com.hmelj.app.push

import com.hmelj.app.sync.DeviceEvents
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/** Eine Mail, wie sie auf dem Handy liegt, soweit eine Benachrichtigung sie braucht. */
data class NoticeMail(
    val id: Long, val sender: String, val subject: String, val preview: String, val seen: Boolean,
    /** Der Nutzer hat sie auf diesem Handy schon verschoben, markiert oder sonst angefasst. */
    val known: Boolean = false,
)

/** Was die Benachrichtigungsleiste zeigen soll. */
interface Notices {
    /** Wahr, wenn sie wirklich zu sehen ist. */
    suspend fun show(payload: PushPayload, mail: NoticeMail?, quiet: Boolean): Boolean

    fun count(unread: Int)
}

/**
 * Macht aus den Ereignissen des Servers Benachrichtigungen, in ihrer Reihenfolge und jede nur
 * einmal, gleich ob sie über die stehende Verbindung kommen oder abgeholt wurden.
 */
class PushEvents(
    private val prefs: PushPrefs,
    private val notices: Notices,
    /** Holt die Mail aufs Handy, damit sie beim Antippen schon da ist. Null, wenn das jetzt nicht geht. */
    private val fetch: suspend (PushPayload) -> NoticeMail?,
    /** Meldet dem Server, dass etwas zu sehen war. */
    private val acknowledge: (testId: String?) -> Unit,
    private val awake: Awake,
    private val now: () -> Long,
) : DeviceEvents {
    private val lock = Mutex()
    private var lastRing = -RING_PAUSE_MS
    private var lastAnswer = -ANSWER_PAUSE_MS

    override val since: Long? get() = prefs.cursor

    override fun stayAwake() = awake.begin()

    override fun mayRest() = awake.end()

    override suspend fun handle(event: String, id: Long, data: JsonObject) = lock.withLock {
        when (event) {
            "notify" -> notify(id, data)
            "badge" -> count(data)
            "hello" -> {
                count(data)
                // Das erste Mal: Was vorher war, will niemand mehr gemeldet haben.
                if (prefs.cursor == null) prefs.cursor = data.long("cursor")
            }
            "cursor" -> data.long("cursor")?.let { prefs.cursor = it }
        }
    }

    /** Die Antwort von `/api/device/pull`. */
    suspend fun take(answer: JsonObject) = lock.withLock {
        val events = (answer["events"] as? JsonArray).orEmpty().mapNotNull { entry ->
            val event = entry as? JsonObject
            (event?.long("seq") ?: return@mapNotNull null) to (event["payload"] as? JsonObject ?: return@mapNotNull null)
        }
        for ((id, payload) in events) notify(id, payload)
        answer.long("cursor")?.let { prefs.cursor = it }
        count(answer)
    }

    private suspend fun notify(id: Long, data: JsonObject) {
        if (id > 0 && id <= (prefs.cursor ?: 0)) return
        val payload = PushPayload.parse(data)
        payload.unreadTotal?.let(notices::count)
        if (!payload.badgeOnly && !(payload.kind.aboutMail && payload.accountId in prefs.silent.value)) show(payload)
        // Nach einer Pause kommt „3 weitere neue Mails“ zuerst, aber mit der Nummer der letzten, die darin steckt.
        // Ältere Meldungen folgen erst danach, sie dürfen nicht als schon bekannt gelten.
        if (id > 0 && !(payload.late && payload.kind == NoticeKind.MORE)) prefs.cursor = id
    }

    private suspend fun show(payload: PushPayload) {
        val mail = if (payload.kind == NoticeKind.MAIL || payload.kind == NoticeKind.RETURNED) fetch(payload) else null
        // Schon gelesen, oder der Nutzer kennt sie längst: Nach einer Lücke reicht der Server sie trotzdem nach, mit ihrem neuen Ordner.
        if (mail != null && (mail.seen || mail.known) && payload.kind == NoticeKind.MAIL) return
        // Nach einer Pause kommen mehrere auf einmal. Es klingelt nur einmal.
        val quiet = payload.late && now() - lastRing < RING_PAUSE_MS
        if (!notices.show(payload, mail, quiet)) return
        if (!quiet) lastRing = now()
        if (payload.testId != null || now() - lastAnswer > ANSWER_PAUSE_MS) {
            lastAnswer = now()
            acknowledge(payload.testId)
        }
    }

    private fun count(data: JsonObject) {
        (data["unreadTotal"] as? JsonPrimitive)?.intOrNull?.takeIf { it >= 0 }?.let(notices::count)
    }

    private fun JsonObject.long(name: String) = (this[name] as? JsonPrimitive)?.takeIf { it.booleanOrNull == null }?.longOrNull

    private companion object {
        const val RING_PAUSE_MS = 4_000L

        /** „Funktioniert“ für die Geräteliste am Server. Nicht nach jeder einzelnen Mail. */
        const val ANSWER_PAUSE_MS = 60_000L
    }
}
