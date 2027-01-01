package com.hmelj.app.data.db

import com.hmelj.app.data.search.SearchSql
import com.hmelj.app.data.search.SearchTerm
import kotlinx.serialization.Serializable

/** Ein Ordner als Teil einer Liste. */
@Serializable
data class ListFolder(val accountId: String, val folderId: Long)

enum class ListFilter {
    UNREAD,
    FLAGGED,
    ATTACHMENT,

    /** Nur in Gmails „Alle Nachrichten“: was noch in keinem Archivordner liegt. */
    UNARCHIVED,
}

/** Was eine Mailliste zeigt. Mehrere Ordner ergeben „Alle Eingänge“ oder „Mit Unterordnern“. */
@Serializable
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
    private const val SEEN = "COALESCE(o.seen, m.seen)"
    private const val FLAGGED = "COALESCE(o.flagged, m.flagged)"
    private const val COLUMNS_BEFORE = "m.id, m.accountId, m.fromName, m.fromAddress, m.subject, m.preview, m.date, "
    private const val COLUMNS = "$COLUMNS_BEFORE$SEEN, $FLAGGED, m.draft, m.attachmentCount, m.recipients"

    /** Aus diesen Ordnern kommt eine Unterhaltung zusammen, wie am Server. */
    private const val CONVERSATION = "((f.role IS NULL OR f.role NOT IN ('trash', 'junk', 'drafts')) AND f.hidden = 0 AND f.system = 0)"
    private const val OVERLAY = "LEFT JOIN overlay o ON o.mailId = m.id"

    /** „Wieder da“, mit offenen Aktionen: 0 heißt abgehakt. */
    private const val RETURNED = "(SELECT id FROM mail WHERE returnedAt IS NOT NULL AND id NOT IN (SELECT mailId FROM overlay WHERE returned IS NOT NULL) " +
        "UNION ALL SELECT mailId FROM overlay WHERE returned > 0)"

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
        args += limit
        return SqlQuery(
            "SELECT ${if (spec.threaded) threadColumns(spec) else "$COLUMNS, 1"} FROM " +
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
                "o.moved = 0 AND EXISTS (SELECT 1 FROM mail_address a WHERE a.folderId = f.id AND a.mailId = m.id))",
        )
        args += folder.folderId
        if (ListFilter.UNREAD in spec.filters) sql.append(" AND COALESCE(o.seen, m.seen) = 0")
        if (ListFilter.FLAGGED in spec.filters) sql.append(" AND COALESCE(o.flagged, m.flagged) = 1")
        if (ListFilter.ATTACHMENT in spec.filters) sql.append(" AND m.attachmentCount > 0")
        if (ListFilter.UNARCHIVED in spec.filters) {
            sql.append(
                " AND NOT EXISTS (SELECT 1 FROM folder x WHERE x.id IN (${spec.archive.joinToString()}) AND COALESCE(" +
                    "(SELECT p.shown FROM overlay_place p WHERE p.folderId = x.id AND p.mailId = m.id), " +
                    "o.moved = 0 AND EXISTS (SELECT 1 FROM mail_address a WHERE a.folderId = x.id AND a.mailId = m.id)))",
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
        // „Wieder da“ steht abgesetzt über der Liste, nicht noch einmal darin. Eine Unterhaltung steht dort als Ganzes.
        sql.append(
            if (spec.threaded) " AND $threadKey NOT IN (SELECT r.threadKey FROM mail r WHERE r.id IN $RETURNED AND ${visible("r.id", shown(spec))})" else " AND $id NOT IN $RETURNED",
        )
        // Eine neuere derselben Unterhaltung in den gezeigten Ordnern steht für alle.
        if (spec.threaded) {
            sql.append(
                " AND NOT EXISTS (SELECT 1 FROM mail n LEFT JOIN overlay no ON no.mailId = n.id WHERE n.threadKey = $threadKey AND (n.date, n.id) > ($date, $id) " +
                    "AND ${visible("n.id", shown(spec))}${passes(spec)})",
            )
        }
        sql.append(" ORDER BY $date $order, $id $order LIMIT ?")
        args += limit
        return sql.toString()
    }

    /** Die Zeile der neuesten Mail, dazu wie viele es insgesamt sind und ob irgendeine davon ungelesen, markiert oder mit Anhang ist. */
    private fun threadColumns(spec: MailListSpec): String {
        val member = "FROM mail t LEFT JOIN overlay t2 ON t2.mailId = t.id WHERE t.threadKey = m.threadKey AND "
        val shown = visible("t.id", shown(spec))
        return "$COLUMNS_BEFORE$SEEN AND NOT EXISTS (SELECT 1 ${member}COALESCE(t2.seen, t.seen) = 0 AND $shown), " +
            "$FLAGGED OR EXISTS (SELECT 1 ${member}COALESCE(t2.flagged, t.flagged) = 1 AND $shown), m.draft, " +
            "MAX(m.attachmentCount, (SELECT COALESCE(MAX(t.attachmentCount), 0) $member$shown)), m.recipients, " +
            "(SELECT COUNT(*) $member${visible("t.id", "($CONVERSATION OR ${shown(spec)})")})"
    }

    private fun shown(spec: MailListSpec) = "f.id IN (${spec.folders.joinToString { "${it.folderId}" }})"

    /** Liegt die Mail für den Nutzer in einem Ordner f, auf den [where] zutrifft? Offene Aktionen zählen mit. */
    private fun visible(mail: String, where: String) =
        "(EXISTS (SELECT 1 FROM mail_address va CROSS JOIN folder f ON f.id = va.folderId WHERE va.mailId = $mail AND $where AND NOT EXISTS " +
            "(SELECT 1 FROM overlay vo LEFT JOIN overlay_place vp ON vp.folderId = va.folderId AND vp.mailId = vo.mailId WHERE vo.mailId = va.mailId AND COALESCE(vp.shown, vo.moved = 0) = 0)) OR EXISTS " +
            "(SELECT 1 FROM overlay_place vp CROSS JOIN folder f ON f.id = vp.folderId WHERE vp.mailId = $mail AND vp.shown = 1 AND $where))"

    /** Die Filter der Liste für die Mail n. */
    private fun passes(spec: MailListSpec) = buildString {
        if (ListFilter.UNREAD in spec.filters) append(" AND COALESCE(no.seen, n.seen) = 0")
        if (ListFilter.FLAGGED in spec.filters) append(" AND COALESCE(no.flagged, n.flagged) = 1")
        if (ListFilter.ATTACHMENT in spec.filters) append(" AND n.attachmentCount > 0")
        if (ListFilter.UNARCHIVED in spec.filters) append(" AND NOT ${visible("n.id", "f.id IN (${spec.archive.joinToString()})")}")
    }

    /**
     * Alle Mails der Unterhaltung, zu der [mailId] gehört, älteste zuerst. Aus Papierkorb,
     * Spam und Entwürfen nur, wenn die Mail selbst dort liegt.
     *
     * @param hideTrashed Die Mail selbst lag beim Öffnen nicht im Papierkorb: Landet sie dort, verschwindet sie aus der Unterhaltung.
     */
    fun conversation(mailId: Long, hideTrashed: Boolean = false): SqlQuery = SqlQuery(
        "SELECT * FROM (SELECT $COLUMNS, 1 FROM mail m $OVERLAY WHERE m.threadKey = (SELECT threadKey FROM mail WHERE id = $mailId) AND (m.id = $mailId${if (hideTrashed) " AND NOT ${visible("m.id", "f.role = 'trash'")}" else ""} OR " +
            "${visible("m.id", "($CONVERSATION OR f.id IN (SELECT folderId FROM mail_address WHERE mailId = $mailId))")}) " +
            "ORDER BY m.date DESC, m.id DESC LIMIT $LONGEST_CONVERSATION) ORDER BY 7, 1",
        emptyList(),
    )

    fun single(mailId: Long): SqlQuery = SqlQuery("SELECT $COLUMNS, 1 FROM mail m $OVERLAY WHERE m.id = $mailId", emptyList())

    /** Zurückgekehrte Mails der gezeigten Ordner. */
    fun returned(spec: MailListSpec): SqlQuery = SqlQuery(
        "SELECT ${if (spec.threaded) threadColumns(spec) else "$COLUMNS, 1"}, COALESCE(NULLIF(o.returned, 0), m.returnedAt) AS since FROM mail m $OVERLAY " +
            "WHERE m.id IN $RETURNED AND ${visible("m.id", shown(spec))} ORDER BY since DESC, m.id DESC",
        emptyList(),
    )

    /** Die Zeilen der Liste ohne ihren Inhalt, für „Alle auswählen“. */
    fun rowIds(spec: MailListSpec): SqlQuery = older(spec, null, Int.MAX_VALUE).let { SqlQuery("SELECT id FROM (${it.sql})", it.args) }

    /** Alle Mails, für die diese Zeilen stehen: die der Unterhaltung, soweit sie in den gezeigten Ordnern liegen. */
    fun behind(rows: List<Long>, folders: Collection<Long>): SqlQuery {
        val shown = visible("m.id", "f.id IN (${folders.joinToString()})")
        return SqlQuery(
            "SELECT m.id FROM mail m WHERE m.threadKey IN (SELECT threadKey FROM mail WHERE id IN (${rows.joinToString()})) AND $shown ORDER BY m.date DESC, m.id DESC", emptyList(),
        )
    }

    /** Alle Mails dieser Ordner, auch die unter „Wieder da“. Offene Aktionen zählen mit. */
    fun allIn(folders: Collection<Long>, unreadOnly: Boolean): SqlQuery {
        val list = folders.joinToString()
        return SqlQuery(
            "SELECT m.id FROM mail m $OVERLAY WHERE m.id IN (SELECT mailId FROM mail_address WHERE folderId IN ($list) UNION SELECT mailId FROM overlay_place WHERE folderId IN ($list) AND shown = 1) " +
                "AND ${visible("m.id", "f.id IN ($list)")}${if (unreadOnly) " AND $SEEN = 0" else ""} ORDER BY m.date DESC, m.id DESC",
            emptyList(),
        )
    }

    /**
     * Suche im Bestand, neueste zuerst. Geht die Mails nach Datum durch und prüft sie gegen
     * die Treffer: So kostet auch ein Wort, das in jeder zweiten Mail steht, wenig.
     */
    fun search(spec: SearchSpec, limit: Int, from: ListKey? = null, newer: Boolean = false): SqlQuery {
        val args = mutableListOf<Any>()
        val where = matches(spec, args)
        val order = if (newer) "ASC" else "DESC"
        if (from != null) {
            where += "(d.date, d.id) ${if (newer) ">" else "<"} (?, ?)"
            args += from.date
            args += from.mailId
        }
        args += limit
        return SqlQuery(
            "SELECT $COLUMNS, 1 FROM (SELECT d.id, d.date FROM mail d WHERE ${where.joinToString(" AND ")} " +
                "ORDER BY d.date $order, d.id $order LIMIT ?) k JOIN mail m ON m.id = k.id $OVERLAY ORDER BY k.date DESC, k.id DESC",
            args,
        )
    }

    /** Zahl der Treffer, höchstens [limit]. */
    fun searchCount(spec: SearchSpec, limit: Int): SqlQuery {
        val args = mutableListOf<Any>()
        val where = matches(spec, args)
        args += limit
        return SqlQuery("SELECT COUNT(*) FROM (SELECT 1 FROM mail d WHERE ${where.joinToString(" AND ")} LIMIT ?)", args)
    }

    /** Welche dieser Mails die Suche trifft. */
    fun searchAmong(spec: SearchSpec, ids: List<Long>): SqlQuery {
        val args = mutableListOf<Any>()
        val where = matches(spec, args)
        return SqlQuery("SELECT d.id FROM mail d WHERE d.id IN (${ids.joinToString()}) AND ${where.joinToString(" AND ")}", args)
    }

    /** Diese Mails als Zeilen, neueste zuerst. Ohne die, die gerade in keinem Ordner liegen. */
    fun rows(ids: List<Long>): SqlQuery =
        SqlQuery("SELECT $COLUMNS, 1 FROM mail m $OVERLAY WHERE m.id IN (${ids.joinToString()}) AND m.orphanedAt IS NULL ORDER BY m.date DESC, m.id DESC", emptyList())

    private fun matches(spec: SearchSpec, args: MutableList<Any>): MutableList<String> {
        // Mails, die gerade in keinem Ordner liegen, lassen sich nicht zeigen.
        val where = mutableListOf("d.id NOT IN (SELECT id FROM mail WHERE orphanedAt IS NOT NULL)")
        for (term in spec.terms) where += SearchSql.required(term, args)
        for (term in spec.excluded) where += SearchSql.excluded(term, args)
        if (spec.accountId != null) {
            where += "d.accountId = ?"
            args += spec.accountId
        }
        if (spec.folderIds.isNotEmpty()) where += visible("d.id", "f.id IN (${spec.folderIds.joinToString()})")
        if (spec.unread) where += "COALESCE((SELECT x.seen FROM overlay x WHERE x.mailId = d.id), d.seen) = 0"
        if (spec.withAttachment) where += "d.attachmentCount > 0"
        return where
    }

    private const val LONGEST_CONVERSATION = 300
}

/** Was gesucht wird und wo. */
data class SearchSpec(
    val terms: List<SearchTerm>,
    /** Null: in allen Konten. */
    val accountId: String? = null,
    /** Leer: in allen Ordnern. */
    val folderIds: List<Long> = emptyList(),
    val unread: Boolean = false,
    val withAttachment: Boolean = false,
    val excluded: List<SearchTerm> = emptyList(),
) {
    /** Ohne Begriff und ohne Ordner gibt es nichts zu suchen: Das wäre der ganze Bestand. */
    val isEmpty: Boolean get() = terms.isEmpty() && excluded.isEmpty() && folderIds.isEmpty()

    companion object {
        /** Kein Ordner trägt diese Nummer: für `in:` mit einem Namen, den es nicht gibt. */
        const val NOWHERE = -1L
    }
}
