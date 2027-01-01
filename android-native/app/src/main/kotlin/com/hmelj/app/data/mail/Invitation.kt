package com.hmelj.app.data.mail

import com.hmelj.app.data.net.WirePerson
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull

/** Kalenderpost, wie der Server sie aus der Mail liest (server/icalendar.js, `parseInvitation`). */
@Serializable
data class Invitation(
    /** REQUEST, CANCEL, REPLY oder PUBLISH. */
    val method: String = "PUBLISH",
    val status: String? = null,
    val summary: String = "",
    val location: String? = null,
    val start: Moment? = null,
    val end: Moment? = null,
    val allDay: Boolean = false,
    val recurrence: JsonElement? = null,
    val organizer: Guest? = null,
    val attendees: List<Guest> = emptyList(),
    /** Was der Nutzer geantwortet hat, von welchem Gerät auch immer. */
    val answered: Answered? = null,
    /** Was daraus im Kalender von hmelj wurde. Null bei Exchange und Microsoft, die führen ihren eigenen. */
    val calendar: InCalendar? = null,
) {
    @Serializable
    data class Moment(
        val iso: String = "",
        /** Uhrzeit in einer Zeitzone, die niemand kennt. Sie wird gezeigt, wie sie dasteht, und nie umgerechnet. */
        val floating: Boolean = false,
        val zone: String? = null,
    )

    @Serializable
    data class Guest(val name: String? = null, val address: String? = null, val status: String? = null) {
        val person: WirePerson get() = WirePerson(name, address)
        val label: String get() = name?.ifBlank { null } ?: address.orEmpty()
    }

    @Serializable
    data class Answered(val action: String, val at: Long = 0)

    @Serializable
    data class InCalendar(
        val did: String? = null, val can: String? = null, val why: String? = null, val state: String? = null, val timeChanged: Boolean = false, val mine: String? = null, val event: JsonElement? = null,
    )

    val cancelled: Boolean get() = method == "CANCEL" || status == "CANCELLED"

    /** Antworten lässt sich nur auf eine Einladung, die noch gilt. */
    val canAnswer: Boolean get() = method == "REQUEST" && !cancelled && calendar?.state != "cancelled"
    val repeats: Boolean get() = recurrence != null && recurrence != JsonNull

    /** Der Veranstalter hat ihn verschoben, nachdem die Antwort feststand. */
    val moved: Boolean get() = calendar?.let { it.timeChanged && answered == null && it.can == null && it.state != "cancelled" && !it.mine.isNullOrEmpty() && it.mine != "NEEDS-ACTION" } == true

    /** Was oben steht, wenn es keine gewöhnliche Einladung ist. */
    val kind: String? get() = when {
        cancelled -> "Termin abgesagt"
        method == "REPLY" -> "Antwort auf deine Einladung"
        method == "REQUEST" -> null
        else -> "Termin"
    }

    /** Tag und Uhrzeit, in zwei Zeilen. Die zweite fehlt bei ganzen Tagen. */
    fun whenLines(zone: ZoneId = ZoneId.systemDefault(), today: LocalDate = LocalDate.now(zone)): Pair<String, String?>? {
        val from = start ?: return null
        fun day(date: LocalDate) = (if (date.year == today.year) DAY else DAY_YEAR).format(date)
        fun span(first: LocalDateTime, last: LocalDateTime?, after: String): Pair<String, String> = when {
            last == null || last == first -> day(first.toLocalDate()) to "${TIME.format(first)} Uhr$after"
            last.toLocalDate() == first.toLocalDate() -> day(first.toLocalDate()) to "${TIME.format(first)} bis ${TIME.format(last)} Uhr$after"
            else -> "${day(first.toLocalDate())}, ${TIME.format(first)} Uhr" to "bis ${day(last.toLocalDate())}, ${TIME.format(last)} Uhr$after"
        }
        return try {
            if (allDay) {
                val first = LocalDate.parse(from.iso.take(10))
                // Das Ende nennt den Tag danach.
                val last = end?.let { LocalDate.parse(it.iso.take(10)).minusDays(1) } ?: first
                return (if (last.isAfter(first)) "${day(first)} bis ${day(last)}" else day(first)) to "Ganztägig"
            }
            if (from.floating) span(LocalDateTime.parse(from.iso.take(19)), end?.let { LocalDateTime.parse(it.iso.take(19)) }, from.zone?.ifBlank { null }?.let { " ($it)" }.orEmpty())
            else span(at(from, zone), end?.let { at(it, zone) }, "")
        } catch (_: DateTimeParseException) {
            null
        }
    }

    /** Ob und wann sich dieser Termin im Kalender findet, in einem Satz. Dazu, was der Knopf daneben tut. */
    val calendarLine: Pair<String, String?>? get() {
        val calendar = calendar ?: return null
        if (method == "REQUEST" && calendar.state == "cancelled") return "Dieser Termin wurde inzwischen abgesagt." to null
        calendar.can?.let { can ->
            val why = when {
                can == "add" -> "Steht noch nicht im Kalender"
                calendar.why == "sender" && can == "reply" -> "Nicht von selbst eingetragen: Die Mail kommt nicht von der Person, die antwortet."
                calendar.why == "sender" -> "Nicht von selbst übernommen: Die Mail kommt nicht vom Veranstalter."
                calendar.why == "organizer" -> "Nicht von selbst übernommen: In deinem Kalender hat der Termin einen anderen Veranstalter."
                calendar.why == "auth" -> "Nicht von selbst übernommen: Der Absender ließ sich nicht bestätigen."
                else -> "Noch nicht im Kalender übernommen"
            }
            return why to when (can) { "add" -> "Eintragen"; "update" -> "Änderung übernehmen"; "cancel" -> "Aus dem Kalender nehmen"; else -> "Antwort eintragen" }
        }
        val there = calendar.event != null && calendar.event != JsonNull
        return when {
            calendar.state == "older" -> "Diese Mail ist überholt, im Kalender steht eine neuere Fassung."
            calendar.did == "removed" -> if (method == "CANCEL") "Abgesagt und aus dem Kalender genommen" else "Aus dem Kalender genommen"
            calendar.did == "nowhere" -> NOWHERE
            there && calendar.did == "added" -> "In den Kalender eingetragen"
            there && calendar.did == "updated" -> "Im Kalender geändert"
            there && calendar.did == "replied" -> "Antwort im Kalender eingetragen"
            there -> "Steht im Kalender"
            else -> null
        }?.let { it to null }
    }

    companion object {
        private val DAY = DateTimeFormatter.ofPattern("EEEE, d. MMMM", Locale.GERMAN)
        private val DAY_YEAR = DateTimeFormatter.ofPattern("EEEE, d. MMMM yyyy", Locale.GERMAN)
        private val TIME = DateTimeFormatter.ofPattern("HH:mm")
        private const val NOWHERE = "Nicht im Kalender: Es gibt keinen, in den sich etwas eintragen lässt."

        private fun at(moment: Moment, zone: ZoneId) = Instant.parse(moment.iso).atZone(zone).toLocalDateTime()

        /** Was mit dem Kalender geschah, nach einer Antwort. Leer, wenn es nichts zu sagen gibt. */
        fun outcome(did: String?): String = when (did) {
            "added" -> "In den Kalender eingetragen."
            "updated" -> "Im Kalender geändert."
            "removed" -> "Aus dem Kalender genommen."
            "replied" -> "Antwort im Kalender eingetragen."
            "cancelled" -> "Dieser Termin wurde inzwischen abgesagt."
            "nowhere" -> NOWHERE
            "conflict" -> "Im Kalender steht unter dieser Kennung ein Termin von jemand anderem, er blieb unverändert."
            "failed" -> "In den Kalender ließ er sich nicht eintragen."
            else -> ""
        }
    }
}

enum class InviteAnswer(val action: String, val label: String, val done: String) {
    ACCEPT("accept", "Zusagen", "Zugesagt"),
    TENTATIVE("tentative", "Vielleicht", "Mit Vielleicht geantwortet"),
    DECLINE("decline", "Absagen", "Abgesagt");

    companion object {
        fun of(action: String?) = entries.firstOrNull { it.action == action }
    }
}

/** Wie sich ein Newsletter abbestellen lässt (server/unsubscribe.js). */
@Serializable
data class WayOut(
    /** post und mail erledigt der Server, open ist eine Seite, auf der der Nutzer selbst fertig wird. */
    val method: String = "open",
    val label: String = "",
    val http: String? = null,
    /** body: Der Server hat den Link im Text gefunden, der Absender nennt ihn nicht selbst. */
    val source: String? = null,
)

/** Ein schon erledigtes Abbestellen. */
@Serializable
data class Left(val method: String = "open", val at: Long = 0, val target: String? = null, val from: String? = null)

@Serializable
data class PendingAnswer(val kind: String, val at: Long)
