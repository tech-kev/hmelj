package com.hmelj.app.data.search

import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import java.text.Normalizer
import java.time.DateTimeException
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** Ein Suchbegriff. Ohne [field] kann [text] überall stehen. */
data class SearchTerm(val field: String?, val text: String)

/** Ein Begriff aus `in:`: Er wählt Ordner, statt Mails zu prüfen. */
data class FolderTerm(val text: String, val quoted: Boolean, val excluded: Boolean)

/** Was verlangt und was ausgeschlossen ist. */
data class SearchWords(val required: List<SearchTerm> = emptyList(), val excluded: List<SearchTerm> = emptyList())

/**
 * Die Suchsprache von hmelj, Zeichen für Zeichen wie `public/js/searchSyntax.js`. Dort steht,
 * was jeder Begriff bedeutet. Wer hier etwas ändert, ändert es dort zuerst und erzeugt dann
 * mit `test-server/suche.mjs` die Vergleichswerte neu, an denen SearchSyntaxTest beides misst.
 */
object SearchSyntax {
    data class Token(val sign: String, val field: String?, val text: String, val quoted: Boolean, val start: Int, val end: Int)

    /** Halboffenes Zeitfenster: [from] gehört dazu, [to] nicht mehr. Genau eines ist gesetzt. */
    data class Window(val from: Long? = null, val to: Long? = null)

    val DATE_FIELDS = setOf("before", "after", "newer_than", "older_than")
    private val TEXT_FIELDS = setOf("from", "to", "subject", "body", "filetype", "filename")

    /** Alle Namen, hinter denen ein Doppelpunkt etwas bedeutet. */
    val FIELDS = TEXT_FIELDS + DATE_FIELDS + setOf("has", "is", "in", "larger", "smaller")

    // Ausgeschrieben, weil Android und Java unter \s und \d nicht dasselbe verstehen wie ein Browser.
    private const val SPACE = "\\t\\n\\u000B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF"
    private val TOKEN = Regex("([+-]?)(?:([a-zA-Z]+(?:_than)?):)?(?:\"([^\"]*)(?:\"|\\z)|([^$SPACE]+))")
    private val SPACES = Regex("[$SPACE]+")
    private val EDGES = Regex("\\A[$SPACE]+|[$SPACE]+\\z")
    private val END = Regex("[$SPACE]+\\z")
    private val SIZE = Regex("([0-9]+(?:[.,][0-9]+)?)(b|kb?|mb?|gb?)?", RegexOption.IGNORE_CASE)
    private val YEAR_FIRST = Regex("([0-9]{4})[-/]([0-9]{1,2})[-/]([0-9]{1,2})")
    private val DAY_FIRST = Regex("([0-9]{1,2})\\.([0-9]{1,2})\\.([0-9]{4})")
    private val SPAN = Regex("([0-9]{1,4})([dwmy])", RegexOption.IGNORE_CASE)
    private val INSTANT = Regex("@([0-9]+)")
    private const val LARGEST = 9_007_199_254_740_991.0
    private const val DAY_MS = 86_400_000L

    /** Ohne Groß und Klein, und ob ein Umlaut aus einem oder zwei Zeichen besteht, ist egal. */
    fun fold(text: String): String = Normalizer.normalize(text, Normalizer.Form.NFC).lowercase()

    private fun trim(text: String) = EDGES.replace(text, "")

    /** „5M“, „1,5MB“ oder „2048“ in Bytes, sonst null. */
    fun parseSize(text: String): Long? {
        val (number, unit) = SIZE.matchEntire(trim(text))?.destructured ?: return null
        val factor = when (unit.firstOrNull()?.lowercaseChar()) {
            'k' -> 1024.0
            'm' -> 1024.0 * 1024
            'g' -> 1024.0 * 1024 * 1024
            else -> 1.0
        }
        return Math.floor(number.replace(',', '.').toDouble() * factor + 0.5).takeIf { it <= LARGEST }?.toLong()
    }

    /** „2026-12-24“, „2026/12/24“ oder „24.12.2026“. Null, wenn es den Tag nicht gibt. */
    fun parseDay(text: String): LocalDate? {
        val clean = trim(text)
        val (year, month, day) = YEAR_FIRST.matchEntire(clean)?.destructured?.let { (y, m, d) -> listOf(y, m, d) }
            ?: DAY_FIRST.matchEntire(clean)?.destructured?.let { (d, m, y) -> listOf(y, m, d) } ?: return null
        return try {
            LocalDate.of(year.toInt(), month.toInt(), day.toInt()).takeIf { it.year >= 1900 }
        } catch (_: DateTimeException) {
            null
        }
    }

    /** „7d“, „2w“, „3m“ oder „1y“ als Zahl und Einheit. */
    private fun parseSpan(text: String): Pair<Int, Char>? {
        val (number, unit) = SPAN.matchEntire(trim(text))?.destructured ?: return null
        return number.toInt().takeIf { it > 0 }?.let { it to unit.single().lowercaseChar() }
    }

    /** Was ein Zeitbegriff bedeutet. Beide genannten Tage zählen mit. */
    fun dateWindow(term: SearchTerm, now: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): Window {
        val at = INSTANT.matchEntire(term.text)?.groupValues?.get(1)?.let { it.toLongOrNull() ?: Long.MAX_VALUE }
        return when (term.field) {
            "after" -> Window(from = at ?: start(requireNotNull(parseDay(term.text)), zone))
            "before" -> Window(to = at ?: start(requireNotNull(parseDay(term.text)).plusDays(1), zone))
            else -> {
                val (number, unit) = requireNotNull(parseSpan(term.text))
                val cut = when (unit) {
                    'd' -> now - number * DAY_MS
                    'w' -> now - number * 7 * DAY_MS
                    // Derselbe Tag des Monats, oder sein letzter, wenn es ihn nicht gibt.
                    else -> Instant.ofEpochMilli(now).atZone(zone).minusMonths(number * if (unit == 'y') 12L else 1L).toInstant().toEpochMilli()
                }
                if (term.field == "newer_than") Window(from = cut) else Window(to = cut)
            }
        }
    }

    private fun start(day: LocalDate, zone: ZoneId) = day.atStartOfDay(zone).toInstant().toEpochMilli()

    /** Null, wenn Name und Wert nicht zusammenpassen. Dann bleibt alles gewöhnlicher Text. */
    private fun fieldOf(name: String, value: String): SearchTerm? {
        val field = name.lowercase()
        val small = value.lowercase()
        val fits = when (field) {
            in TEXT_FIELDS -> true
            "has" -> small == "attachment"
            "is" -> return (if (small == "flagged") "starred" else small).takeIf { it in setOf("unread", "read", "starred") }?.let { SearchTerm(field, it) }
            "in" -> trim(value).isNotEmpty()
            "larger", "smaller" -> parseSize(value) != null
            "before", "after" -> parseDay(value) != null || INSTANT.matches(value)
            "newer_than", "older_than" -> parseSpan(value) != null
            else -> false
        }
        return if (fits) SearchTerm(field, value) else null
    }

    /** Alle Begriffe in der Reihenfolge, in der sie dastehen. */
    fun tokens(raw: String): List<Token> = TOKEN.findAll(raw).mapNotNull { match ->
        val sign = match.groupValues[1]
        val prefix = match.groupValues[2]
        val quoted = match.groups[3]?.value
        // Ein nicht geschlossenes Anführungszeichen gilt bis zum Ende.
        val open = quoted != null && !(match.value.length > 1 && match.value.endsWith('"'))
        val value = if (quoted != null) (if (open) END.replace(quoted, "") else quoted) else match.groupValues[4]
        if (value.isEmpty()) return@mapNotNull null
        val known = if (prefix.isEmpty()) null else fieldOf(prefix, value)
        Token(sign, known?.field, known?.text ?: if (prefix.isEmpty()) value else "$prefix:$value", quoted != null, match.range.first, match.range.last + 1)
    }.toList()

    fun parse(raw: String): SearchWords {
        val (excluded, required) = tokens(raw).partition { it.sign == "-" }
        return SearchWords(required.map { SearchTerm(it.field, it.text) }, excluded.map { SearchTerm(it.field, it.text) })
    }

    /** Ersetzt Begriffe: Ein Text tritt an ihre Stelle, ein leerer entfernt sie, null lässt sie stehen. */
    fun rewrite(raw: String, change: (Token) -> String?): String {
        val out = StringBuilder()
        var at = 0
        var changed = false
        for (token in tokens(raw)) {
            val new = change(token) ?: continue
            out.append(raw, at, token.start).append(new)
            at = token.end
            changed = true
        }
        return if (changed) trim(SPACES.replace(out.append(raw, at, raw.length), " ")) else raw
    }

    /** Trennt die Begriffe `in:` ab. Sie wählen Ordner, statt Mails zu prüfen. */
    fun splitFolders(raw: String): Pair<List<FolderTerm>, String> {
        val terms = mutableListOf<FolderTerm>()
        val rest = rewrite(raw) { token ->
            if (token.field != "in") return@rewrite null
            terms += FolderTerm(token.text, token.quoted, excluded = token.sign == "-")
            ""
        }
        return terms to rest
    }

    // Ordner

    private val KEYWORDS = mapOf(
        "inbox" to setOf("inbox", "posteingang", "prejeto"),
        "sent" to setOf("sent", "gesendet", "poslano"),
        "drafts" to setOf("drafts", "draft", "entwürfe", "entwuerfe", "brouillons", "osnutki"),
        "trash" to setOf("trash", "bin", "papierkorb", "corbeille", "koš"),
        "spam" to setOf("spam", "junk"),
        "archive" to setOf("archive", "archiv", "arhiv"),
        "all" to setOf("all", "alle"),
        "anywhere" to setOf("anywhere", "überall", "ueberall"),
    )
    private val SPECIAL = mapOf(
        "sent" to (FolderRole.SENT to "\\Sent"), "drafts" to (FolderRole.DRAFTS to "\\Drafts"), "trash" to (FolderRole.TRASH to "\\Trash"),
        "spam" to (FolderRole.SPAM to "\\Junk"), "archive" to (FolderRole.ARCHIVE to "\\Archive"),
    )

    /** Nur andere Ansichten: Sie mitzulesen, zeigte dieselbe Mail zweimal. */
    private val VIRTUAL = setOf("\\All", "\\Flagged", "\\Important")

    /** Die Ordner eines Kontos, die gemeint sind, und die Namen, zu denen es dort keinen gibt. */
    class Folders(val found: List<FolderEntity>, val unknown: List<String>)

    /** @param boxes Welche Ordner laut Kontoeinstellung Gesendet, Archiv usw. sind: Rolle → Pfad. */
    fun resolveFolders(terms: List<FolderTerm>, folders: List<FolderEntity>, boxes: Map<String, String>): Folders {
        val unknown = mutableListOf<String>()
        fun lookup(term: FolderTerm): List<FolderEntity> {
            val key = if (term.quoted) null else fold(term.text).let { word -> KEYWORDS.entries.firstOrNull { word in it.value }?.key }
            return (if (key == null) emptyList() else byKeyword(key, folders, boxes)).ifEmpty { byName(term.text, folders) }.ifEmpty { unknown += term.text; emptyList() }
        }
        val (excluded, wanted) = terms.partition { it.excluded }
        val found = LinkedHashSet(if (wanted.isEmpty()) byKeyword("all", folders, boxes) else wanted.flatMap(::lookup))
        for (term in excluded) found -= lookup(term).toSet()
        return Folders(found.toList(), unknown)
    }

    private fun byKeyword(key: String, folders: List<FolderEntity>, boxes: Map<String, String>): List<FolderEntity> {
        if (key == "inbox") return folders.filter { it.specialUse == "\\Inbox" || it.path.equals("INBOX", ignoreCase = true) }.take(1)
        if (key == "all" || key == "anywhere") {
            val bins = folders.filter { it.specialUse == "\\Trash" || it.specialUse == "\\Junk" || it.path == boxes[FolderRole.TRASH] || it.path == boxes[FolderRole.SPAM] }
            // Gmails „Alle Nachrichten“ enthält jede Mail einmal und steht deshalb für den ganzen Baum.
            val everything = folders.firstOrNull { it.specialUse == "\\All" }
            val base = if (everything != null) folders.filter { it == everything || it.path == boxes[FolderRole.SENT] }
            else folders.filter { !it.hidden && it.specialUse !in VIRTUAL && it !in bins }
            return if (key == "all") base else base + bins
        }
        val (role, use) = SPECIAL.getValue(key)
        return folders.filter { !boxes[role].isNullOrEmpty() && it.path == boxes[role] }.ifEmpty { folders.filter { it.specialUse == use } }
    }

    private fun byName(text: String, folders: List<FolderEntity>): List<FolderEntity> {
        // Das Trennzeichen kennt die App nur aus dem Weg zum Ordner darüber.
        fun way(folder: FolderEntity): String {
            val split = folder.parentPath?.takeIf { it.isNotEmpty() && folder.path.startsWith(it) }?.let { folder.path.getOrNull(it.length) }
            return fold(if (split == null) folder.path else folder.path.replace(split, '/'))
        }
        val wanted = fold(text).trim('/')
        return folders.filter { fold(it.path) == wanted || way(it) == wanted }.ifEmpty { folders.filter { way(it).endsWith("/$wanted") || fold(it.name) == wanted } }
    }
}
