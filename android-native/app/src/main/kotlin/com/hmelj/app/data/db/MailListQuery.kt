package com.hmelj.app.data.db

/** Ein Ordner als Teil einer Liste. */
data class ListFolder(val accountId: String, val folderId: Long)

enum class ListFilter {
    UNREAD,
    FLAGGED,
    ATTACHMENT,

    /** Nur in Gmails „Alle Nachrichten“: was noch in keinem Archivordner liegt. */
    UNARCHIVED,
}

/** Was eine Mailliste zeigt. Mehrere Ordner ergeben „Alle Eingänge“ oder „Mit Unterordnern“. */
data class MailListSpec(
    val folders: List<ListFolder>,
    /** Alle müssen zutreffen. */
    val filters: Set<ListFilter> = emptySet(),
    /** Unterhaltungen als eine Zeile, die neueste Mail steht für alle. */
    val threaded: Boolean = false,
    /** Der Archivordner samt Unterordnern, für [ListFilter.UNARCHIVED]. */
    val archive: List<Long> = emptyList(),
)

/** Eine Stelle in der Liste. Die Nummer entscheidet, wenn zwei Mails gleich alt sind. */
data class ListKey(val date: Long, val mailId: Long)

class SqlQuery(val sql: String, val args: List<Any>)

/**
 * Baut die Abfrage für ein Stück der Liste ab einer Stelle, statt Zeilen zu überspringen:
 * Seite 4000 kostet damit so viel wie Seite 1. Jeder Ordner liefert seine Zeilen schon
 * sortiert aus dem Index, zusammengeführt wird nur, was gebraucht wird.
 *
 * Mails mit offenen Aktionen (overlay) sind immer wenige. Sie werden aus der schnellen
 * Abfrage ausgenommen und mit ihrem sichtbaren Zustand einzeln dazugegeben.
 */
object MailListQuery {
    private const val COLUMNS =
        "m.id, m.accountId, m.fromName, m.fromAddress, m.subject, m.preview, m.date, COALESCE(o.seen, m.seen), " +
            "COALESCE(o.flagged, m.flagged), m.draft, m.attachmentCount, m.recipients"
    private const val OVERLAY = "LEFT JOIN overlay o ON o.mailId = m.id"
    private const val RETURNED = "(SELECT id FROM mail WHERE returnedAt IS NOT NULL)"

    fun older(spec: MailListSpec, from: ListKey?, limit: Int): SqlQuery = build(spec, from, limit, newer = false)

    /** Die [limit] nächsten Zeilen über der Stelle, trotzdem neueste zuerst. */
    fun newer(spec: MailListSpec, from: ListKey, limit: Int): SqlQuery = build(spec, from, limit, newer = true)

    private fun build(spec: MailListSpec, from: ListKey?, limit: Int, newer: Boolean): SqlQuery {
        require(spec.folders.isNotEmpty())
        val order = if (newer) "ASC" else "DESC"
        val args = mutableListOf<Any>()
        val parts = spec.folders.flatMap { folder ->
            listOf(untouched(spec, folder, from, limit, newer, order, args), touched(spec, folder, from, limit, newer, order, args))
        }.joinToString(" UNION ALL ") { "SELECT * FROM ($it)" }
        val threadCount = if (spec.threaded) {
            "(SELECT COUNT(*) FROM (${inThread("k.folderId", "k.threadKey", "")}))"
        } else {
            "1"
        }
        args += limit
        return SqlQuery(
            "SELECT $COLUMNS, $threadCount AS threadCount FROM " +
                "(SELECT date, mailId, MIN(folderId) AS folderId, threadKey FROM ($parts) " +
                "GROUP BY date, mailId ORDER BY date $order, mailId $order LIMIT ?) k " +
                "JOIN mail m ON m.id = k.mailId $OVERLAY ORDER BY k.date DESC, k.mailId DESC",
            args,
        )
    }

    /** Mails ohne offene Aktion, so wie der Server sie kennt. */
    private fun untouched(
        spec: MailListSpec, folder: ListFolder, from: ListKey?, limit: Int, newer: Boolean, order: String, args: MutableList<Any>,
    ): String {
        // Ungelesen und Markiert sind meist wenige: Dann führt deren Index, sonst der des Ordners.
        val filters = spec.filters
        val leading = listOf(ListFilter.UNREAD, ListFilter.FLAGGED).firstOrNull { it in filters }
        val date = if (leading != null) "m.date" else "a.date"
        val id = if (leading != null) "m.id" else "a.mailId"
        val sql = StringBuilder("SELECT a.date, a.mailId, a.folderId, a.threadKey FROM ")
        args += folder.folderId
        // CROSS JOIN legt für SQLite die Reihenfolge fest.
        if (leading != null) {
            sql.append("mail m CROSS JOIN mail_address a ON a.folderId = ? AND a.mailId = m.id WHERE m.accountId = ?")
            args += folder.accountId
        } else {
            sql.append("mail_address a ")
            if (ListFilter.ATTACHMENT in filters) sql.append("CROSS JOIN mail m ON m.id = a.mailId ")
            sql.append("WHERE a.folderId = ?")
        }
        if (ListFilter.UNREAD in filters) sql.append(" AND m.seen = 0")
        // Das Plus verbietet hier den Index, damit der andere führt.
        if (ListFilter.FLAGGED in filters) sql.append(if (leading == ListFilter.FLAGGED) " AND m.flagged = 1" else " AND +m.flagged = 1")
        if (ListFilter.ATTACHMENT in filters) sql.append(" AND m.attachmentCount > 0")
        if (ListFilter.UNARCHIVED in filters) {
            sql.append(" AND NOT EXISTS (SELECT 1 FROM mail_address x WHERE x.mailId = $id AND x.folderId IN (${spec.archive.joinToString()}))")
        }
        sql.append(" AND $id NOT IN (SELECT mailId FROM overlay)")
        sql.append(rest(spec, date, id, "a.folderId", "a.threadKey", from, newer, order, args, limit))
        return sql.toString()
    }

    /** Mails mit offenen Aktionen, in dem Ordner und Zustand, in dem der Nutzer sie sieht. */
    private fun touched(
        spec: MailListSpec, folder: ListFolder, from: ListKey?, limit: Int, newer: Boolean, order: String, args: MutableList<Any>,
    ): String {
        val sql = StringBuilder(
            "SELECT m.date, m.id AS mailId, f.id AS folderId, m.threadKey FROM folder f JOIN overlay o CROSS JOIN mail m ON m.id = o.mailId " +
                "WHERE f.id = ? AND COALESCE((SELECT p.shown FROM overlay_place p WHERE p.folderId = f.id AND p.mailId = m.id), " +
                "EXISTS (SELECT 1 FROM mail_address a WHERE a.folderId = f.id AND a.mailId = m.id))",
        )
        args += folder.folderId
        if (ListFilter.UNREAD in spec.filters) sql.append(" AND COALESCE(o.seen, m.seen) = 0")
        if (ListFilter.FLAGGED in spec.filters) sql.append(" AND COALESCE(o.flagged, m.flagged) = 1")
        if (ListFilter.ATTACHMENT in spec.filters) sql.append(" AND m.attachmentCount > 0")
        if (ListFilter.UNARCHIVED in spec.filters) {
            sql.append(
                " AND NOT EXISTS (SELECT 1 FROM folder x WHERE x.id IN (${spec.archive.joinToString()}) AND COALESCE(" +
                    "(SELECT p.shown FROM overlay_place p WHERE p.folderId = x.id AND p.mailId = m.id), " +
                    "EXISTS (SELECT 1 FROM mail_address a WHERE a.folderId = x.id AND a.mailId = m.id)))",
            )
        }
        sql.append(rest(spec, "m.date", "m.id", "f.id", "m.threadKey", from, newer, order, args, limit))
        return sql.toString()
    }

    private fun rest(
        spec: MailListSpec, date: String, id: String, folderId: String, threadKey: String, from: ListKey?, newer: Boolean, order: String,
        args: MutableList<Any>, limit: Int,
    ): String {
        val sql = StringBuilder()
        if (from != null) {
            sql.append(" AND ($date, $id) ${if (newer) ">" else "<"} (?, ?)")
            args += from.date
            args += from.mailId
        }
        // „Wieder da“ steht abgesetzt über der Liste, nicht noch einmal darin.
        sql.append(" AND $id NOT IN $RETURNED")
        if (spec.threaded) sql.append(" AND NOT EXISTS (${inThread(folderId, threadKey, "($date, $id)")})")
        sql.append(" ORDER BY $date $order, $id $order LIMIT ?")
        args += limit
        return sql.toString()
    }

    /** Die im Ordner sichtbaren Mails einer Unterhaltung, mit [after] nur die neueren. */
    private fun inThread(folderId: String, threadKey: String, after: String): String {
        fun newer(key: String) = if (after.isEmpty()) "" else " AND $key > $after"
        return "SELECT n.mailId FROM mail_address n WHERE n.folderId = $folderId AND n.threadKey = $threadKey${newer("(n.date, n.mailId)")} " +
            "AND n.mailId NOT IN (SELECT p.mailId FROM overlay_place p WHERE p.folderId = $folderId) " +
            "UNION ALL SELECT p.mailId FROM overlay_place p CROSS JOIN mail pm ON pm.id = p.mailId " +
            "WHERE p.folderId = $folderId AND p.shown = 1 AND pm.threadKey = $threadKey${newer("(pm.date, pm.id)")}"
    }

    /** Zurückgekehrte Mails der gezeigten Ordner. */
    fun returned(spec: MailListSpec): SqlQuery = SqlQuery(
        "SELECT $COLUMNS, 1 AS threadCount, m.returnedAt FROM mail m $OVERLAY WHERE m.returnedAt IS NOT NULL AND EXISTS " +
            "(SELECT 1 FROM mail_address a WHERE a.mailId = m.id AND a.folderId IN (${spec.folders.joinToString { "?" }}) AND NOT EXISTS " +
            "(SELECT 1 FROM overlay_place p WHERE p.folderId = a.folderId AND p.mailId = m.id AND p.shown = 0)) " +
            "ORDER BY m.returnedAt DESC, m.id DESC",
        spec.folders.map { it.folderId },
    )

    /**
     * Suche im Bestand, neueste zuerst. Geht die Mails nach Datum durch und prüft sie gegen
     * die Treffer: So kostet auch ein Wort, das in jeder zweiten Mail steht, wenig.
     */
    fun search(terms: List<SearchIndex.Term>, accountId: String?, limit: Int, from: ListKey? = null): SqlQuery {
        require(terms.isNotEmpty())
        val args = mutableListOf<Any>()
        // Mails, die gerade in keinem Ordner liegen, lassen sich nicht zeigen.
        val where = mutableListOf("d.id NOT IN (SELECT id FROM mail WHERE orphanedAt IS NOT NULL)")
        for (term in terms) {
            val head = if (term.head != null) {
                args += term.head
                "SELECT rowid FROM mail_head_fts WHERE mail_head_fts MATCH ? UNION ALL "
            } else {
                ""
            }
            args += term.text
            where += "d.id IN (${head}SELECT rowid FROM mail_text_fts WHERE mail_text_fts MATCH ?)"
        }
        if (accountId != null) {
            where += "d.accountId = ?"
            args += accountId
        }
        if (from != null) {
            where += "(d.date, d.id) < (?, ?)"
            args += from.date
            args += from.mailId
        }
        args += limit
        return SqlQuery(
            "SELECT $COLUMNS, 1 AS threadCount FROM (SELECT d.id, d.date FROM mail d WHERE ${where.joinToString(" AND ")} " +
                "ORDER BY d.date DESC, d.id DESC LIMIT ?) k JOIN mail m ON m.id = k.id $OVERLAY ORDER BY k.date DESC, k.id DESC",
            args,
        )
    }
}
