package com.hmelj.app.data.actions

/** Was der Nutzer mit Mails tut. Der Name steht im Ausgang ([ActionPayload.doing]) und bleibt deshalb, wie er ist. */
enum class Doing {
    ARCHIVE,
    UNARCHIVE,

    /** In den Papierkorb, nie weiter. Was dort schon liegt, bleibt unberührt. */
    DELETE,

    /** Nur, was der Nutzer genau so bestätigt hat, siehe [MailActions.permanent]. */
    DELETE_FOR_GOOD,
    MOVE,
    SPAM,
    NOT_SPAM,
    READ,
    UNREAD,
    STAR,
    UNSTAR,
    SNOOZE,
    RESNOOZE,
    WAKE,

    /** „Wieder da“ abgehakt. */
    RETURNED_DONE;

    /** Ändert nur Markierungen. */
    val onlyMarks get() = this in listOf(READ, UNREAD, STAR, UNSTAR)

    companion object {
        /** Null bei einem Eintrag, den eine andere Fassung der App geschrieben hat. */
        fun of(name: String): Doing? = entries.firstOrNull { it.name == name }
    }
}
