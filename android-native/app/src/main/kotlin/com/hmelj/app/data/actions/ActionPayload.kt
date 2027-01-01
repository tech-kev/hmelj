package com.hmelj.app.data.actions

import com.hmelj.app.data.net.ServerJson
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient

/** Werte von OutboxEntity.kind. Alle außer [JOB] und [JOB_UNDO] heißen wie in `POST /api/actions`. */
object ActionKind {
    const val FLAGS = "flags"
    const val MOVE = "move"
    const val REFILE = "refile"

    /** Endgültig, siehe [Doing.DELETE_FOR_GOOD]. In den Papierkorb geht es mit [MOVE]: Das löscht auch dann nichts, wenn sich inzwischen etwas geändert hat. */
    const val DELETE = "delete"
    const val SNOOZE = "snooze"
    const val RESNOOZE = "resnooze"
    const val WAKE = "wake"
    const val RETURNED_DONE = "returned-done"
    const val UNDO = "undo"

    /** Sehr viele Mails: eine Aufgabe am Server (`POST /api/jobs`), dort läuft sie ohne das Handy weiter. */
    const val JOB = "job"
    const val JOB_UNDO = "job-undo"

    /** Sie nennen Einträge des Servers, keine Mails. */
    val ON_RECORDS = setOf(RESNOOZE, WAKE, RETURNED_DONE)
}

/** Was eine Aktion außer ihren Mails braucht. Was davon zum Server geht, ändert sich ab dem ersten Versuch nicht mehr. */
@Serializable
data class ActionPayload(
    /** Was der Nutzer getan hat, für den Postausgang: der Name aus [Doing]. */
    val doing: String = "",
    val add: List<String> = emptyList(),
    val remove: List<String> = emptyList(),
    /** Pfad des Zielordners, und wie er auf dem Handy heißt. */
    val target: String? = null,
    val targetName: String? = null,
    val box: String? = null,
    val revert: Boolean = false,
    val wakeAt: Long? = null,
    /** Kennungen von Zurückgestelltem oder „Wieder da“, siehe [ActionKind.ON_RECORDS]. */
    val records: List<String> = emptyList(),
    /** Kennung und Art der Aktion, die zurückgenommen wird. */
    val of: String? = null,
    val ofKind: String? = null,
    /** Die Zeit davor, wenn eine geänderte Zeit zurückgenommen wird. */
    val wakeBefore: Long? = null,
    /** Eine Mail, die noch nicht auf dem Handy ist, zum Beispiel aus einer Benachrichtigung. */
    val unknown: MailAddress? = null,
    /** Nur Beiwerk einer anderen Aktion aus demselben Zug: Misslingt es, erfährt der Nutzer davon nichts. */
    val aside: Boolean = false,
    val subject: String = "",
    /** Serveraufgabe: was sie tut, ihre Kennung, sobald es sie gibt, und wie weit sie ist. */
    val op: String? = null,
    val jobId: String? = null,
    /** [jobId] ist schon die Aufgabe, die zurücknimmt. */
    val undoing: Boolean = false,
    /** Aufgaben, die es vor dem ersten Versuch schon gab. Eine weitere ist die eigene, auch wenn die Antwort fehlte. */
    val jobsBefore: List<String>? = null,
    val done: Int = 0,
    val failed: Int = 0,
    val total: Int = 0,
    /** So oft hintereinander kam auf sie keine brauchbare Antwort, obwohl der Server sonst antwortet. */
    val stumbles: Int = 0,
    /** Was sie tun sollte, ist auf dem Handy beschädigt. So geht sie nicht hinaus. */
    @Transient val unreadable: Boolean = false,
) {
    /** Unlesbares bleibt es: Ein leerer Inhalt sähe sonst beim nächsten Mal gültig aus. */
    fun encode(): String = if (unreadable) "" else ServerJson.encodeToString(serializer(), this)

    companion object {
        fun of(json: String): ActionPayload = readOr(ActionPayload(unreadable = true)) { ServerJson.decodeFromString(serializer(), json) }
    }
}

@Serializable
data class MailAddress(val folder: String, val uid: String, val uidv: String? = null, val messageId: String? = null)

/** Wie eine Mail vor der Aktion aussah. */
@Serializable
data class MailBefore(val folders: List<Long> = emptyList(), val seen: Boolean = false, val flagged: Boolean = false, val returnedAt: Long? = null, val returnedIds: String? = null) {
    fun encode(): String = ServerJson.encodeToString(serializer(), this)

    companion object {
        /** Ist es beschädigt, steht kein Ordner darin, und damit ist auch kein Löschen bestätigt. */
        fun of(json: String): MailBefore = readOr(MailBefore()) { ServerJson.decodeFromString(serializer(), json) }
    }
}

/** Beschädigtes darf weder den Ausgang noch eine Seite zum Absturz bringen, sonst endete die App bei jedem Start. */
private inline fun <T> readOr(damaged: T, read: () -> T): T = try {
    read()
} catch (_: IllegalArgumentException) {
    damaged
}
