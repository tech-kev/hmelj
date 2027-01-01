package com.hmelj.app.ui.compose

import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.compose.Recipients
import com.hmelj.app.ui.sort.shortMoment

/** „Betreff“ für Sätze und Zeilen, nie leer. */
fun subjectOf(subject: String) = subject.ifBlank { "Kein Betreff" }

/** „an Nora Stein, Jonas Falk“. */
fun toLine(line: String): String = Recipients.parse(line).let { all -> if (all.isEmpty()) "Noch kein Empfänger" else "an " + all.joinToString { it.label } }

/** Warum eine Mail nicht hinausging, als Satz. */
fun reasonOf(draft: DraftEntity): String = when (draft.state) {
    DraftState.PARTLY -> "Abgelehnt für ${draft.errorText.orEmpty()}. Alle anderen haben sie bekommen."
    DraftState.UNCLEAR -> "Die Verbindung zum Mailserver riss beim Senden ab. Vielleicht kam sie trotzdem an. Sieh unter „Gesendet“ nach oder frag nach, bevor du sie noch einmal sendest."
    else -> when (draft.error) {
        DraftError.FATE -> when (draft.errorText) {
            "sent" -> "Dieser Entwurf wurde schon von einem anderen Gerät aus verschickt."
            "discarded" -> "Dieser Entwurf wurde auf einem anderen Gerät verworfen."
            "scheduled" -> "Dieser Entwurf ist schon auf einem anderen Gerät geplant und geht von dort hinaus. Du findest ihn unter „Geplant“."
            else -> "Dieser Entwurf geht gerade von einem anderen Gerät hinaus."
        }
        DraftError.ATTACHMENT_GONE -> "Der Anhang „${draft.errorText.orEmpty()}“ liegt nicht mehr am Server."
        DraftError.FILE_MISSING -> (draft.errorText?.let { "Der Anhang „$it“ fehlt" } ?: "Ein Anhang fehlt") + " auf dem Handy. Öffne sie, hänge ihn neu an oder sende ohne ihn."
        DraftError.TOO_BIG -> "Die Anhänge sind zusammen zu groß."
        DraftError.ACCOUNT_GONE -> "Das Konto gibt es nicht mehr."
        DraftError.EXPIRED -> "Sie wartet seit über 80 Tagen. Ob sie doch verschickt wurde, lässt sich nicht mehr feststellen."
        DraftError.MAYBE_SENT -> "Sie war gerade unterwegs, als du sie zurückgeholt hast. Vielleicht kam sie an. Sieh unter „Gesendet“ nach oder frag nach, bevor du sie noch einmal sendest."
        DraftError.MAIL_SERVER -> "Der Mailserver hat sie abgelehnt" + draft.errorText?.ifBlank { null }?.let { ": $it" }.orEmpty().trimEnd('.') + "."
        else -> "Der Server hat sie abgelehnt" + draft.errorText?.ifBlank { null }?.let { ": $it" }.orEmpty().trimEnd('.') + "."
    }
}

/** Solange das Zurückholen nicht feststeht. */
const val MAY_STILL_GO = "Bis der Server antwortet, kann sie noch hinausgehen."

/** Was schon mehrmals nicht ging. Aufgegeben ist es nicht. */
fun troubleOf(draft: DraftEntity): String? = troubleOf(draft.error, draft.errorText, draft.state == DraftState.RECALLING)

fun troubleOf(recall: RecallEntity): String? = troubleOf(recall.error, recall.errorText, recalling = true)

private fun troubleOf(error: String?, text: String?, recalling: Boolean): String? = when (error) {
    DraftError.TROUBLE -> (if (recalling) "Der Server gibt sie gerade nicht zurück" else "Der Server nimmt sie gerade nicht an") + text?.ifBlank { null }?.let { ": $it" }.orEmpty().trimEnd('.') + "."
    DraftError.NO_ANSWER -> "Der Server ist da, antwortet hier aber nicht."
    DraftError.PHONE_FULL -> "Das Handy ist voll. Schaffe Platz."
    DraftError.PHONE -> "Auf dem Handy ging dabei etwas schief."
    else -> null
}

fun failedTitle(draft: DraftEntity): String = when (draft.state) {
    DraftState.UNCLEAR -> "Vielleicht nicht gesendet"
    DraftState.FAILED -> if (draft.error == DraftError.MAYBE_SENT) "Vielleicht nicht gesendet" else if (draft.plannedElsewhere) "Nicht noch einmal gesendet" else "Nicht gesendet"
    DraftState.PARTLY -> "Nicht bei allen angekommen"
    else -> "Nicht gesendet"
}

/** Was mit einer wartenden Mail gerade ist. */
fun waitingTitle(draft: DraftEntity): String = when (draft.state) {
    DraftState.RECALLING -> if (draft.discard) "Wird verworfen" else "Wird zurückgeholt"
    DraftState.WAITING -> draft.sendAt?.let { "Senden am ${shortMoment(it)}" } ?: "Senden"
    DraftState.ACCEPTED -> draft.sendAt?.let { "Geplant für ${shortMoment(it)}" } ?: "Wird gesendet"
    else -> "Wird gesendet"
}

/** Sie geht von woanders hinaus. Von hier aus noch einmal hieße: zweimal beim Empfänger. */
val DraftEntity.plannedElsewhere: Boolean get() = state == DraftState.FAILED && error == DraftError.FATE && errorText != "sent" && errorText != "discarded"

val DraftEntity.hasFailed: Boolean get() = state == DraftState.FAILED || state == DraftState.UNCLEAR || state == DraftState.PARTLY
