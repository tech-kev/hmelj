package com.hmelj.app.data.search

import java.time.LocalDate

/** Die Auswahl „Zeitraum“. */
enum class Period(val label: String, val term: String) {
    WEEK("Letzte 7 Tage", "newer_than:7d"),
    MONTH("Letzte 30 Tage", "newer_than:30d"),
    YEAR("Letztes Jahr", "newer_than:1y"),
    OLDER("Älter als ein Jahr", "older_than:1y"),
}

/** Was die Auswahlen neben dem Suchfeld in den Suchtext schreiben und daraus lesen. So stehen sie auch in einer gemerkten Suche. */
object SearchText {
    private val UNFINISHED = Regex("(?:\\A|(?<=[\\s]))[+-]?(${SearchSyntax.FIELDS.joinToString("|")}):\"?\\z", RegexOption.IGNORE_CASE)

    /** Ohne einen Begriff, von dem erst der Name dasteht: Nach „from:“ sucht niemand. */
    fun finished(raw: String): String = UNFINISHED.replace(raw.trimEnd(), "").trimEnd()

    /** Setzt [terms] an die Stelle aller verlangten Begriffe dieser Felder. Ausgeschlossenes bleibt. */
    fun replace(raw: String, fields: Set<String>, terms: List<String>): String {
        val rest = SearchSyntax.rewrite(finished(raw)) { if (it.field in fields && it.sign != "-") "" else null }
        return (listOf(rest) + terms).filter { it.isNotEmpty() }.joinToString(" ")
    }

    /** Die Werte der verlangten Begriffe dieses Feldes. */
    fun values(raw: String, field: String): List<String> = SearchSyntax.tokens(raw).filter { it.field == field && it.sign != "-" }.map { it.text }

    /** Wer der Absender sein soll, null ohne Angabe. */
    fun from(raw: String): String? = values(raw, "from").joinToString(" ").ifEmpty { null }

    fun withFrom(raw: String, who: String?): String = replace(raw, setOf("from"), listOfNotNull(who?.let { term("from", it) }))

    fun withPeriod(raw: String, period: Period?): String = replace(raw, SearchSyntax.DATE_FIELDS, listOfNotNull(period?.term))

    fun withDays(raw: String, first: LocalDate, last: LocalDate): String = replace(raw, SearchSyntax.DATE_FIELDS, listOf("after:$first", "before:$last"))

    /** Was auf „Zeitraum“ steht, null ohne eine Angabe im Text. */
    fun periodLabel(raw: String, day: (LocalDate) -> String): String? {
        val terms = SearchSyntax.tokens(raw).filter { it.field in SearchSyntax.DATE_FIELDS && it.sign != "-" }.ifEmpty { return null }
        terms.singleOrNull()?.let { one -> Period.entries.firstOrNull { it.term.equals("${one.field}:${one.text}", ignoreCase = true) }?.let { return it.label } }
        fun dayOf(field: String) = terms.singleOrNull { it.field == field }?.let { SearchSyntax.parseDay(it.text) }
        val after = dayOf("after")
        val before = dayOf("before")
        return when {
            terms.size == 2 && after != null && before != null -> "${day(after)} bis ${day(before)}"
            terms.size == 1 && after != null -> "Ab ${day(after)}"
            terms.size == 1 && before != null -> "Bis ${day(before)}"
            else -> "Zeitraum"
        }
    }

    /** Ein Wert mit Leerzeichen braucht Anführungszeichen, und eigene darf er dann nicht haben. */
    fun term(field: String, value: String): String {
        val clean = value.replace(Regex("[\\s\"]+"), " ").trim()
        return if (clean.any { it.isWhitespace() }) "$field:\"$clean\"" else "$field:$clean"
    }

    fun namesFolder(raw: String): Boolean = SearchSyntax.tokens(raw).any { it.field == "in" }
}
