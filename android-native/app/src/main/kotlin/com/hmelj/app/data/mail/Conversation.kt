package com.hmelj.app.data.mail

import com.hmelj.app.data.net.WirePerson
import com.hmelj.app.sync.parsePeople

/** Regeln für eine Unterhaltung, Mails immer älteste zuerst. */
object Conversation {
    /** Ab so vielen Mails verschwindet die Mitte hinter „weitere Mails zeigen“. */
    private const val FOLDED_FROM = 6
    private const val MOST_OPEN = 10
    private const val MOST_EXPANDED = 20
    private const val MOST_NAMES = 3

    /** Was beim Öffnen aufgeklappt ist: die geöffnete, die neueste und alle ungelesenen, auf Wunsch alle. Jede kostet Speicher, deshalb begrenzt. */
    fun openAtStart(rows: List<MailRow>, opened: Long, all: Boolean): Set<Long> =
        rows.asReversed().filter { all || !it.seen }.take(if (all) MOST_EXPANDED else MOST_OPEN).mapTo(HashSet()) { it.id }
            .apply { add(opened); rows.lastOrNull()?.let { add(it.id) } }

    /** Die zugeklappten zwischen der ersten und den letzten zwei. */
    fun hidden(rows: List<MailRow>, isOpen: (Long) -> Boolean): Set<Long> {
        if (rows.size < FOLDED_FROM) return emptySet()
        val middle = rows.subList(1, rows.size - 2).filterNot { isOpen(it.id) }
        return if (middle.size < 2) emptySet() else middle.mapTo(HashSet()) { it.id }
    }

    /** „4 Mails mit Nora, Lasse und dir“. */
    fun summary(rows: List<MailRow>, people: People): String {
        val others = rows.flatMap { row -> listOf(WirePerson(row.fromName, row.fromAddress)) + parsePeople(row.recipients) }
            .filterNot { it.address.isNullOrBlank() || people.isMe(it.address) }.distinctBy { it.address!!.lowercase() }.map(::firstName).distinct()
        val named = others.take(if (others.size == MOST_NAMES + 1) MOST_NAMES - 1 else MOST_NAMES)
        val rest = others.size - named.size
        val all = named + listOfNotNull(if (rest > 0) "$rest weiteren" else null) + "dir"
        return "${rows.size} Mails mit " + if (all.size == 1) "dir" else all.dropLast(1).joinToString() + " und dir"
    }

    private fun firstName(person: WirePerson): String {
        val name = person.name.orEmpty().trim()
        if (name.isEmpty() || '@' in name) return person.address.orEmpty().substringBefore('@')
        // „Winter, Nora“
        val given = if (',' in name) name.substringAfter(',').trim().ifEmpty { name } else name
        return given.substringBefore(' ').trim('"', '\'', ',')
    }

    /** „an mich, Lasse König“. */
    fun recipients(to: List<WirePerson>, people: People): String {
        if (to.isEmpty()) return "ohne Empfänger"
        val names = to.sortedByDescending { people.isMe(it.address.orEmpty()) }
            .map { if (people.isMe(it.address.orEmpty())) "mich" else it.name.orEmpty().ifBlank { it.address.orEmpty() } }.distinct()
        val rest = names.size - MOST_NAMES
        return "an " + names.take(MOST_NAMES).joinToString() + if (rest > 0) " und $rest weitere" else ""
    }

    /** Geht eine Antwort an mehr als einen anderen? */
    fun repliesToAll(sender: WirePerson, to: List<WirePerson>, cc: List<WirePerson>, people: People): Boolean =
        (listOf(sender) + to + cc).mapNotNull { it.address?.trim()?.lowercase()?.ifEmpty { null } }.distinct().filterNot(people::isMe).size > 1
}
