package com.hmelj.app.data.compose

import com.hmelj.app.data.net.WirePerson

/** Ein Empfänger, wie er im Feld steht. Bei einer Gruppe ist [address] leer. */
data class Recipient(val name: String, val address: String, val group: Boolean = false) {
    val valid: Boolean get() = group || Recipients.isAddress(address)

    /** Was in der Liste der Empfänger steht, wie im Web. */
    fun format(): String = when {
        group -> Recipients.GROUP + name
        name.isBlank() || name.equals(address, ignoreCase = true) -> address
        else -> "${Recipients.quoted(name.trim())} <$address>"
    }

    val label: String get() = if (group) name else name.ifBlank { address }
}

/** Empfängerzeilen: kommagetrennt, wie der Server sie erwartet (public/js/compose.js). */
object Recipients {
    const val GROUP = "👥 "

    fun of(person: WirePerson) = Recipient(person.name.orEmpty().replace(LINE, " ").trim(), person.address.orEmpty().trim())

    fun format(all: List<Recipient>): String = all.joinToString(", ") { it.format() }

    fun parse(line: String): List<Recipient> = split(line).mapNotNull(::one)

    /** Trennt an Komma, Semikolon und Zeilenende, aber nicht in Anführungszeichen oder spitzen Klammern. */
    fun split(line: String): List<String> {
        val parts = ArrayList<String>()
        val part = StringBuilder()
        var quoted = false
        var angle = false
        var i = 0
        while (i < line.length) {
            val c = line[i]
            when {
                quoted && c == '\\' && i + 1 < line.length -> { part.append(c).append(line[++i]) }
                c == '"' -> { quoted = !quoted; part.append(c) }
                !quoted && c == '<' -> { angle = true; part.append(c) }
                !quoted && c == '>' -> { angle = false; part.append(c) }
                !quoted && !angle && (c == ',' || c == ';' || c == '\n') -> { parts += part.toString(); part.clear() }
                else -> part.append(c)
            }
            i++
        }
        parts += part.toString()
        return parts.map { it.trim() }.filter { it.isNotEmpty() }
    }

    fun one(text: String): Recipient? {
        val clean = text.replace(LINE, " ").trim().ifEmpty { return null }
        if (clean.startsWith(GROUP.trim())) return Recipient(clean.removePrefix(GROUP.trim()).trim(), "", group = true)
        val open = clean.lastIndexOf('<')
        if (open < 0 || !clean.endsWith('>')) return Recipient("", clean)
        return Recipient(unquoted(clean.substring(0, open).trim()), clean.substring(open + 1, clean.length - 1).trim())
    }

    fun isAddress(text: String) = ADDRESS.matches(text)

    internal fun quoted(name: String) = if (name.any { it in SPECIAL }) "\"" + name.replace("\\", "\\\\").replace("\"", "\\\"") + "\"" else name

    private fun unquoted(name: String) =
        if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) name.substring(1, name.length - 1).replace(Regex("\\\\(.)"), "$1") else name

    /** Ohne Anführungszeichen trennte ein Komma im Namen die Zeile an der falschen Stelle. */
    private const val SPECIAL = ",;<>\"@()[]:\\"
    private val LINE = Regex("[\\r\\n\\t]+")
    private val ADDRESS = Regex("[^\\s@<>,;:\"()\\[\\]\\\\]{1,64}@[^\\s@<>,;:\"()\\[\\]\\\\]{1,253}")
}

/** Ein Vorschlag unter dem Empfängerfeld. */
data class Suggestion(val recipient: Recipient, val detail: String)

/** Eigene Adressen zuerst, dann Gruppen, dann Kontakte, wie am Server (`/api/contacts/suggestions`). */
object Suggestions {
    private const val GROUPS = 10
    private const val CONTACTS = 20

    fun of(typed: String, own: List<WireIdentity>, groups: List<WireGroup>, contacts: List<WireContact>, already: List<Recipient>): List<Suggestion> {
        val wanted = typed.trim().lowercase().ifEmpty { return emptyList() }
        val taken = already.mapTo(HashSet()) { if (it.group) Recipients.GROUP + it.name else it.address.lowercase() }
        fun fits(vararg texts: String?) = texts.any { it != null && wanted in it.lowercase() }
        val mine = own.filter { fits(it.name, it.email) }.map { Recipient(it.name, it.email) }
        val others = contacts.filter { fits(it.name, it.email) && !it.email.isNullOrBlank() }.map { Recipient(it.name.orEmpty(), it.email.orEmpty()) }
            .sortedByDescending { starts(it, wanted) }.take(CONTACTS)
        val teams = groups.filter { it.name.isNotBlank() && fits(it.name) && Recipients.GROUP + it.name !in taken }.take(GROUPS)
            .map { Suggestion(Recipient(it.name, "", group = true), "Gruppe") }
        fun shown(list: List<Recipient>) = list.filter { Recipients.isAddress(it.address) && taken.add(it.address.lowercase()) }.map { Suggestion(it, if (it.name.isBlank()) "" else it.address) }
        return shown(mine) + teams + shown(others)
    }

    private fun starts(person: Recipient, wanted: String) = person.address.lowercase().startsWith(wanted) || person.name.lowercase().split(' ').any { it.startsWith(wanted) }
}
