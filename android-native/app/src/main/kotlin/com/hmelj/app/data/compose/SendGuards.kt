package com.hmelj.app.data.compose

import com.hmelj.app.data.net.ServerSettings
import java.text.Normalizer

/** Was vor dem Senden zu fragen ist. */
enum class SendQuestion {
    /** Ein Anhang, den niemand entfernt hat, ist nicht mehr da. */
    FILE_MISSING,
    NO_ATTACHMENT,
    NO_SUBJECT,
}

/** Die Nachfragen vor dem Senden, wie public/js/composeGuards.js. */
object SendGuards {
    /** @param text nur der eigene Text. Ein Zitat oder die Signatur sagt nichts über diese Mail. */
    fun questions(settings: ServerSettings, subject: String, text: String, attachments: Int): List<SendQuestion> = buildList {
        if (settings.attachmentReminder && attachments == 0 && mentionsAttachment(text)) add(SendQuestion.NO_ATTACHMENT)
        if (settings.subjectReminder && subject.isBlank()) add(SendQuestion.NO_SUBJECT)
    }

    /** In welcher Sprache jemand schreibt, weiß die App nicht, also gelten alle Listen. */
    fun mentionsAttachment(text: String): Boolean {
        val hay = Normalizer.normalize(text, Normalizer.Form.NFC)
        return hay.isNotBlank() && PATTERNS.any { it.containsMatchIn(hay) }
    }

    /** Wer bei „Allen antworten“ dazugekommen wäre. */
    fun wouldAdd(to: List<String>, cc: List<String>, replyingTo: List<String>, isMine: (String) -> Boolean): List<String> {
        val skip = replyingTo.mapTo(HashSet()) { it.trim().lowercase() }
        return (to + cc).map { it.trim().lowercase() }.filter { it.isNotEmpty() && !isMine(it) && skip.add(it) }
    }

    /** Ein Wortstamm: bis zu drei Buchstaben mehr gelten als Endung. */
    private val STEMS = listOf(
        "attached", "attaching", "attachment", "attachments", "enclosed", "enclosing", "see attached", "find attached", "i attach",
        "priloga", "prilogi", "prilogo", "priloge", "prilogah", "prilog", "priložen", "priložena", "priloženo", "priloženi", "prilozeno", "prilozen",
        "prilagam", "prilagamo", "pripenjam", "pripenjamo", "pripeto", "priponka", "priponki", "priponko", "v prilogi", "v priponki",
        "angehängt", "angehaengt", "angehangen", "anhängend", "anhaengend", "beigefügt", "beigefuegt", "angefügt", "angefuegt", "beiliegend",
        "ci-joint", "ci joint", "pièce jointe", "pièces jointes", "piece jointe", "pieces jointes", "en pj", "en p.j", "je joins", "je vous joins", "je te joins",
        "vous trouverez joint", "en annexe", "annexé", "annexe", "joint à ce", "joint a ce",
    )

    /** Muss als ganzes Wort passen. „Anhänger“ beginnt wie „Anhänge“, und eine „Anlage“ ist auch eine Heizung. */
    private val WHOLE = listOf(
        "pfa", "anbei", "(?:datei|mail)?anhang(?:e?s)?", "(?:datei|mail)?anh(?:ä|ae)ngen?", "attachments?", "anzuh(?:ä|ae)ngen", "(?:beizu|anzu|bei)f(?:ü|ue)gen",
        "(?:in der|in den|als|siehe|s\\.|laut|gem(?:ä|ae)(?:ß|ss)) anlagen?", "anlagen?:", "h(?:ä|ae)ngen? (?:(?:ich|wir) )?(?:dir|euch|ihnen)",
    ) + listOf("h(?:ä|ae)ng(?:e|en|t)" to "an", "f(?:ü|ue)gen?" to "(?:an|bei)", "legen?" to "bei", "lieg(?:t|en)" to "bei").map { (verb, rest) ->
        "$verb(?: [^.,;:!?\\n]{1,80})? $rest(?=[^\\S\\n]*(?:[.,;:!?)\\n–-]|$|(?:und|oder|sowie) ))"
    }

    private val PATTERNS = (STEMS.map { stem -> stem.split(' ').joinToString(" ", transform = Regex::escape) + "\\p{L}{0,3}" } + WHOLE)
        .map { Regex("(^|[^\\p{L}])(?:${it.replace(" ", "\\s+")})([^\\p{L}]|$)", RegexOption.IGNORE_CASE) }
}
