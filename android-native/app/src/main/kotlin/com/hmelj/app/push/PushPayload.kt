package com.hmelj.app.push

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/** Was für eine Meldung der Server schickt. Danach richten sich Kanal und Ziel beim Antippen. */
enum class NoticeKind {
    MAIL,

    /** „12 weitere neue Mails“, wenn viele auf einmal kamen. */
    MORE,

    /** Zurückgestellt und wieder da. */
    RETURNED,
    CALENDAR,

    /** „Noch keine Antwort“ und nicht verschickte geplante Mails. */
    FOLLOW_UP,
    SCHEDULED,

    /** Eine Mail ging nicht raus und liegt jetzt in den Entwürfen. */
    SEND_FAILED,

    /** Eine zurückgestellte Mail ließ sich nicht zurückholen. */
    SNOOZE_FAILED,
    TEST,

    /** Was diese Fassung der App noch nicht kennt. Gezeigt wird der Text des Servers. */
    OTHER,
    ;

    /** Gehört zu einer Mail oder einem Ordner in der Liste: gruppiert, stummschaltbar und weg, sobald es sich erledigt hat. */
    val aboutMail get() = this == MAIL || this == MORE || this == RETURNED
}

/** Eine Meldung des Servers (server/push.js). Ein Feld, das fehlt oder anders ist als erwartet, gilt als nicht gesetzt. */
data class PushPayload(
    val title: String,
    val body: String,
    /** Dieselbe Kennung ersetzt eine frühere Benachrichtigung. */
    val tag: String,
    val kind: NoticeKind,
    val accountId: String?,
    val folder: String?,
    val uid: String?,
    val messageId: String?,
    val unreadTotal: Int?,
    val sentAt: Long?,
    /** Nachgereicht, nachdem das Handy eine Weile nicht erreichbar war. */
    val late: Boolean,
    /** Nur die Zahl der ungelesenen hat sich geändert. */
    val badgeOnly: Boolean,
    val testId: String?,
) {
    companion object {
        fun parse(json: JsonObject): PushPayload {
            val data = json["data"] as? JsonObject ?: JsonObject(emptyMap())
            val account = data.text("accountId")
            val uid = data.text("uid")
            val tag = json.text("tag") ?: "hmelj"
            val testId = json.text("testId") ?: data.text("testId")
            // Bis 1.18.0 gibt es `notice` nicht, und Gespeichertes von davor kommt noch zwei Tage lang ohne.
            val kind = when (val named = json.text("notice") ?: json.text("kind") ?: data.text("kind") ?: kindOf(tag)) {
                "mail" -> NoticeKind.MAIL
                "test" -> NoticeKind.TEST
                "calendar" -> NoticeKind.CALENDAR
                "followup" -> NoticeKind.FOLLOW_UP
                "scheduled", "scheduled-failed" -> NoticeKind.SCHEDULED
                "snooze", "returned" -> NoticeKind.RETURNED
                "send-failed" -> NoticeKind.SEND_FAILED
                "more" -> NoticeKind.MORE
                "return-failed" -> NoticeKind.SNOOZE_FAILED
                else -> if (testId != null || json["test"].primitive()?.booleanOrNull == true) NoticeKind.TEST
                // Nur ohne Art ist es eine neue Mail.
                else if (named != null || account == null) NoticeKind.OTHER else if (uid != null) NoticeKind.MAIL else NoticeKind.MORE
            }
            return PushPayload(
                title = json.text("title").orEmpty(),
                body = json.text("body").orEmpty(),
                tag = tag,
                kind = kind,
                accountId = account,
                folder = data.text("folder"),
                uid = uid,
                messageId = data.text("messageId"),
                unreadTotal = json["unreadTotal"].primitive()?.intOrNull?.takeIf { it >= 0 },
                sentAt = json["sentAt"].primitive()?.longOrNull?.takeIf { it > 0 },
                late = json["catchUp"].primitive()?.booleanOrNull == true,
                badgeOnly = json["badgeOnly"].primitive()?.booleanOrNull == true,
                testId = testId,
            )
        }

        /** Server bis 1.18.0 nennen hier keine Art, nur diese Kennungen. */
        private fun kindOf(tag: String) = when {
            tag.startsWith("hmelj-send-fail-") -> "send-failed"
            tag.startsWith("hmelj-sched-fail-") -> "scheduled-failed"
            tag.startsWith("hmelj-snooze-fail-") -> "return-failed"
            tag == "hmelj-catchup" -> "more"
            else -> null
        }

        private fun JsonElement?.primitive() = this as? JsonPrimitive

        /** Nummern kommen als Zahl oder als Text. */
        private fun JsonObject.text(name: String) = this[name].primitive()?.contentOrNull?.ifEmpty { null }
    }
}
