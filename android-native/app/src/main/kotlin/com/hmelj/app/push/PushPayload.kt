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

    /** Alles andere, zum Beispiel die Testbenachrichtigung. */
    OTHER,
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
            val kind = when (json.text("kind") ?: data.text("kind")) {
                "calendar" -> NoticeKind.CALENDAR
                "followup" -> NoticeKind.FOLLOW_UP
                "scheduled" -> NoticeKind.SCHEDULED
                "snooze" -> NoticeKind.RETURNED
                else -> if (account == null) NoticeKind.OTHER else if (uid != null) NoticeKind.MAIL else NoticeKind.MORE
            }
            return PushPayload(
                title = json.text("title").orEmpty(),
                body = json.text("body").orEmpty(),
                tag = json.text("tag") ?: "hmelj",
                kind = kind,
                accountId = account,
                folder = data.text("folder"),
                uid = uid,
                messageId = data.text("messageId"),
                unreadTotal = json["unreadTotal"].primitive()?.intOrNull?.takeIf { it >= 0 },
                sentAt = json["sentAt"].primitive()?.longOrNull?.takeIf { it > 0 },
                late = json["catchUp"].primitive()?.booleanOrNull == true,
                badgeOnly = json["badgeOnly"].primitive()?.booleanOrNull == true,
                testId = json.text("testId") ?: data.text("testId"),
            )
        }

        private fun JsonElement?.primitive() = this as? JsonPrimitive

        /** Nummern kommen als Zahl oder als Text. */
        private fun JsonObject.text(name: String) = this[name].primitive()?.contentOrNull?.ifEmpty { null }
    }
}
