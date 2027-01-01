package com.hmelj.app.data.search

import java.text.Normalizer

/**
 * Übersetzt Suchbegriffe in Bedingungen für eine Mail `d`. Bedeutung wie `buildCacheSearchClause`
 * im Server, mit drei Unterschieden, die das Verzeichnis auf dem Handy mit sich bringt:
 *
 * - Ein oder zwei Zeichen zählen nur am Wortanfang, im Mailtext nur als ganzes Wort. So kurz
 *   träfe sonst fast alles.
 * - Akzente sind egal, auch im Betreff: „Jose“ findet „José“.
 * - Ein Begriff ohne Feld findet zusätzlich Anhangnamen. Ausschließen tut er deswegen nichts.
 */
object SearchSql {
    fun required(term: SearchTerm, args: MutableList<Any>): String = clause(term, args, excluding = false)

    fun excluded(term: SearchTerm, args: MutableList<Any>): String {
        if (term.field == "larger") return bySize("<=", term.text, args)
        if (term.field == "smaller") return bySize(">=", term.text, args)
        val not = "NOT (${clause(term, args, excluding = true)})"
        return when (term.field) {
            // Was die App nicht weiß, beweist auch nicht das Gegenteil.
            "body" -> "(d.bodyState = 1 AND $not)"
            "filetype", "filename" -> "(d.attachmentCount = 0 OR (d.namesKnown = 1 AND $not))"
            else -> not
        }
    }

    private fun clause(term: SearchTerm, args: MutableList<Any>, excluding: Boolean): String {
        val text = Normalizer.normalize(term.text, Normalizer.Form.NFC).replace("\u0000", "")
        return when (term.field) {
            "from" -> head(listOf("sender"), text, args)
            "to" -> head(listOf("recipients"), text, args)
            "subject" -> head(listOf("subject"), text, args)
            "filename" -> "(d.attachmentCount > 0 AND ${head(listOf("attachments"), text, args)})"
            // Die Namen stehen mit Leerzeichen dahinter im Verzeichnis, damit „doc“ nicht auch „docx“ findet.
            "filetype" -> text.removePrefix(".").let { end -> if (end.isEmpty()) "0" else "(d.attachmentCount > 0 AND ${head(listOf("attachments"), ".$end ", args)})" }
            "body" -> inText("${quote(text)}*", args)
            "has" -> "d.attachmentCount > 0"
            "larger" -> bySize(">", text, args)
            "smaller" -> bySize("<", text, args)
            "is" -> when (text) {
                "starred" -> "COALESCE((SELECT x.flagged FROM overlay x WHERE x.mailId = d.id), d.flagged) = 1"
                else -> "COALESCE((SELECT x.seen FROM overlay x WHERE x.mailId = d.id), d.seen) = ${if (text == "read") 1 else 0}"
            }
            in SearchSyntax.DATE_FIELDS -> SearchSyntax.dateWindow(SearchTerm(term.field, text)).let { window ->
                args += window.from ?: window.to!!
                if (window.from != null) "NULLIF(d.date, 0) >= ?" else "NULLIF(d.date, 0) < ?"
            }
            // Wählt Ordner und ist längst abgetrennt.
            "in" -> "0"
            else -> {
                val columns = listOf("subject", "sender", "recipients") + if (excluding) emptyList() else listOf("attachments")
                val start = quote(text)
                "(${head(columns, text, args)} OR ${inText(if (isShort(text)) start else "$start*", args)})"
            }
        }
    }

    private fun isShort(text: String) = text.codePointCount(0, text.length) < 3

    /** [text] irgendwo in einer dieser Spalten des Verzeichnisses der Kopfdaten. */
    private fun head(columns: List<String>, text: String, args: MutableList<Any>): String {
        if (isShort(text) && !text.all { it.isLetterOrDigit() }) return like(columns, text, args)
        // Drei Zeichen sind das Kürzeste, was das erste Verzeichnis kennt.
        val table = if (isShort(text)) "mail_start_fts" else "mail_head_fts"
        args += "{${columns.joinToString(" ")}} : ${quote(text)}${if (isShort(text)) "*" else ""}"
        return "d.id IN (SELECT rowid FROM $table WHERE $table MATCH ?)"
    }

    /** Kurzes mit Satzzeichen („C#“, „€“) steht in keinem Verzeichnis. */
    private fun like(columns: List<String>, text: String, args: MutableList<Any>): String {
        val pattern = "%" + text.replace(Regex("[\\\\%_]")) { "\\" + it.value } + "%"
        return columns.flatMap(COLUMNS::getValue).joinToString(" OR ", "(", ")") { column ->
            args += pattern
            if (column == NAMES) "EXISTS (SELECT 1 FROM attachment f WHERE f.mailId = d.id AND f.inline = 0 AND f.name LIKE ? ESCAPE '\\')" else "COALESCE(d.$column, '') LIKE ? ESCAPE '\\'"
        }
    }

    private fun inText(match: String, args: MutableList<Any>): String {
        args += match
        return "d.id IN (SELECT rowid FROM mail_text_fts WHERE mail_text_fts MATCH ?)"
    }

    /** Eine unbekannte Größe ist 0 und weder groß noch klein. Die Mails dazu kommen aus dem Index, nicht aus ihren breiten Zeilen. */
    private fun bySize(sign: String, text: String, args: MutableList<Any>): String {
        args += requireNotNull(SearchSyntax.parseSize(text))
        return "d.id IN (SELECT s.id FROM mail s WHERE s.size > 0 AND s.size $sign ?)"
    }

    private fun quote(text: String) = "\"" + text.replace("\"", "\"\"") + "\""

    private const val NAMES = "anhangnamen"
    private val COLUMNS = mapOf(
        "subject" to listOf("subject", "subjectOriginal"), "sender" to listOf("fromName", "fromAddress"), "recipients" to listOf("recipients"), "attachments" to listOf(NAMES),
    )
}
