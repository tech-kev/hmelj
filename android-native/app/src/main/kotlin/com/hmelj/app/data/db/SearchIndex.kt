package com.hmelj.app.data.db

import androidx.room.PooledConnection
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.execSQL

/**
 * Volltextsuche. Room kennt nur FTS4, deshalb stehen die beiden Tabellen hier von Hand.
 * Sie speichern nur den Index, nicht den Text (contentless): Der liegt schon in der Mail.
 *
 * - `mail_head_fts` findet Teile von Wörtern in Betreff, Absender, Empfängern und
 *   Anhangnamen, also „rechnung“ auch in „Jahresabrechnung“.
 * - `mail_text_fts` findet Wörter und Wortanfänge im Mailtext. Teile von Wörtern
 *   mitten im Text bräuchten ein Vielfaches des Platzes.
 *
 * Die rowid ist in beiden [MailEntity.id].
 */
object SearchIndex {
    fun createTables(connection: SQLiteConnection) {
        connection.execSQL(
            "CREATE VIRTUAL TABLE IF NOT EXISTS mail_head_fts USING fts5(subject, sender, recipients, attachments, " +
                "content='', contentless_delete=1, tokenize='trigram remove_diacritics 1')",
        )
        connection.execSQL(
            "CREATE VIRTUAL TABLE IF NOT EXISTS mail_text_fts USING fts5(body, " +
                "content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2')",
        )
    }

    /** Neu eintragen. Eine schon vorhandene Mail vorher entfernen, sonst bleiben ihre alten Wörter stehen. */
    suspend fun putHead(connection: PooledConnection, mailId: Long, subject: String, sender: String, recipients: String, attachments: String) {
        connection.usePrepared("INSERT INTO mail_head_fts(rowid, subject, sender, recipients, attachments) VALUES (?, ?, ?, ?, ?)") {
            it.bindLong(1, mailId)
            it.bindText(2, subject)
            it.bindText(3, sender)
            it.bindText(4, recipients)
            it.bindText(5, attachments)
            it.step()
        }
    }

    suspend fun putText(connection: PooledConnection, mailId: Long, text: String) {
        connection.usePrepared("INSERT INTO mail_text_fts(rowid, body) VALUES (?, ?)") {
            it.bindLong(1, mailId)
            it.bindText(2, text)
            it.step()
        }
    }

    suspend fun removeHead(connection: PooledConnection, mailId: Long) = remove(connection, "mail_head_fts", mailId)

    suspend fun removeText(connection: PooledConnection, mailId: Long) = remove(connection, "mail_text_fts", mailId)

    private suspend fun remove(connection: PooledConnection, table: String, mailId: Long) {
        connection.usePrepared("DELETE FROM $table WHERE rowid = ?") {
            it.bindLong(1, mailId)
            it.step()
        }
    }

    /** Was der Nutzer tippt, in Suchausdrücke übersetzt. Jedes Wort muss vorkommen, egal wo. */
    fun terms(input: String): List<Term> = WORD.findAll(input.lowercase()).map { it.value }.distinct().map { word ->
        Term(
            // Das Trigramm-Verzeichnis kennt nichts Kürzeres als drei Zeichen.
            head = word.takeIf { it.codePointCount(0, it.length) >= 3 }?.let(::quote),
            text = quote(word) + "*",
        )
    }.toList()

    data class Term(val head: String?, val text: String)

    private fun quote(word: String) = "\"" + word.replace("\"", "\"\"") + "\""

    private val WORD = Regex("[\\p{L}\\p{N}]+")
}
