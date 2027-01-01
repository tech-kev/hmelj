package com.hmelj.app.data.db

import androidx.room.PooledConnection
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.execSQL
import com.hmelj.app.data.search.SearchTerm
import java.text.Normalizer

/**
 * Volltextsuche. Room kennt nur FTS4, deshalb stehen die Tabellen hier von Hand.
 * Sie speichern nur den Index, nicht den Text (contentless): Der liegt schon in der Mail.
 *
 * - `mail_head_fts` findet Teile von Wörtern in Betreff, Absender, Empfängern und
 *   Anhangnamen, also „rechnung“ auch in „Jahresabrechnung“.
 * - `mail_start_fts` findet dort auch ein und zwei Zeichen lange Wortanfänge, die das
 *   erste Verzeichnis nicht kennt: „EU“, „Ig“.
 * - `mail_text_fts` findet Wörter und Wortanfänge im Mailtext. Teile von Wörtern
 *   mitten im Text bräuchten ein Vielfaches des Platzes.
 *
 * Die rowid ist in allen [MailEntity.id].
 */
object SearchIndex {
    fun createTables(connection: SQLiteConnection) {
        connection.execSQL(
            "CREATE VIRTUAL TABLE IF NOT EXISTS mail_head_fts USING fts5(subject, sender, recipients, attachments, " +
                "content='', contentless_delete=1, tokenize='trigram remove_diacritics 1')",
        )
        connection.execSQL(
            "CREATE VIRTUAL TABLE IF NOT EXISTS mail_start_fts USING fts5(subject, sender, recipients, attachments, " +
                "content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2', prefix='1 2')",
        )
        connection.execSQL(
            "CREATE VIRTUAL TABLE IF NOT EXISTS mail_text_fts USING fts5(body, " +
                "content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2')",
        )
    }

    /**
     * Neu eintragen. Eine schon vorhandene Mail vorher entfernen, sonst bleiben ihre alten Wörter stehen.
     *
     * @param attachments Alle Namen mit Leerzeichen dazwischen.
     */
    suspend fun putHead(connection: PooledConnection, mailId: Long, subject: String, sender: String, recipients: String, attachments: String) {
        for (table in listOf("mail_head_fts", "mail_start_fts")) {
            connection.usePrepared("INSERT INTO $table(rowid, subject, sender, recipients, attachments) VALUES (?, ?, ?, ?, ?)") {
                it.bindLong(1, mailId)
                it.bindText(2, subject)
                it.bindText(3, sender)
                it.bindText(4, recipients)
                // Am Leerzeichen dahinter erkennt „filetype:“ das Ende eines Namens.
                it.bindText(5, if (attachments.isEmpty()) "" else "$attachments ")
                it.step()
            }
        }
    }

    suspend fun putText(connection: PooledConnection, mailId: Long, text: String) {
        connection.usePrepared("INSERT INTO mail_text_fts(rowid, body) VALUES (?, ?)") {
            it.bindLong(1, mailId)
            it.bindText(2, text)
            it.step()
        }
    }

    suspend fun removeHead(connection: PooledConnection, mailId: Long) {
        remove(connection, "mail_head_fts", mailId)
        remove(connection, "mail_start_fts", mailId)
    }

    /** Alles zu diesen Mails, wenn ein ganzes Konto geht. */
    suspend fun removeAll(connection: PooledConnection, mailIds: List<Long>) {
        for (table in listOf("mail_head_fts", "mail_start_fts", "mail_text_fts")) {
            connection.usePrepared("DELETE FROM $table WHERE rowid IN (${mailIds.joinToString()})") { it.step() }
        }
    }

    suspend fun removeText(connection: PooledConnection, mailId: Long) = remove(connection, "mail_text_fts", mailId)

    private suspend fun remove(connection: PooledConnection, table: String, mailId: Long) {
        connection.usePrepared("DELETE FROM $table WHERE rowid = ?") {
            it.bindLong(1, mailId)
            it.step()
        }
    }

    /** Gewöhnliche Wörter als Suchbegriffe. Jedes muss vorkommen, egal wo. */
    fun terms(input: String): List<SearchTerm> = words(input).map { SearchTerm(null, it) }

    /** Die gesuchten Wörter in Kleinschreibung. Satz- und Sonderzeichen trennen nur. */
    fun words(input: String): List<String> =
        WORD.findAll(Normalizer.normalize(input.take(LONGEST_INPUT), Normalizer.Form.NFC).lowercase()).map { it.value }.distinct().take(MOST_WORDS).toList()

    private const val LONGEST_INPUT = 300
    private const val MOST_WORDS = 12
    private val WORD = Regex("[\\p{L}\\p{N}\\p{M}]+")
}
