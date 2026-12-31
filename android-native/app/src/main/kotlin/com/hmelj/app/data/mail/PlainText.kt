package com.hmelj.app.data.mail

/** Mails ohne HTML. */
object PlainText {
    /**
     * Zeilen bleiben, Adressen lassen sich antippen. Ein Zitat am Ende trägt dieselben
     * Kennzeichen, die der Server im HTML setzt (server/quoteCollapse.js).
     */
    fun toHtml(text: String): String {
        val cut = quoteStart(text) ?: return "<pre>${withLinks(text)}</pre>"
        return "<pre>${withLinks(text.substring(0, cut).trimEnd())}</pre><button class=\"hmelj-quote-toggle\">⋯</button>" +
            "<pre class=\"hmelj-quoted\">${withLinks(text.substring(cut))}</pre>"
    }

    /** Wo der zitierte Verlauf beginnt, wie `splitQuotedText` in public/js/messageFrame.js. */
    internal fun quoteStart(text: String): Int? {
        var at = 0
        val lines = text.split('\n')
        for ((i, line) in lines.withIndex()) {
            if (QUOTE_LINES.any { it.containsMatchIn(line.trimEnd('\r')) } || (GERMAN_FROM.containsMatchIn(line) && i + 1 < lines.size && GERMAN_SENT.containsMatchIn(lines[i + 1]))) {
                // Kurze Reste lohnen das Zuklappen nicht, und eine reine Weiterleitung bleibt offen.
                return at.takeIf { text.substring(0, at).trim().length >= MIN_ABOVE && text.substring(at).trim().length >= MIN_BELOW }
            }
            at += line.length + 1
        }
        return null
    }

    private fun withLinks(text: String): String {
        val out = StringBuilder()
        var at = 0
        for (match in ADDRESS.findAll(text)) {
            out.append(escape(text.substring(at, match.range.first)))
            out.append("<a href=\"").append(escape(linkTarget(match.value))).append("\">").append(escape(match.value)).append("</a>")
            at = match.range.last + 1
        }
        return out.append(escape(text.substring(at))).toString()
    }

    /** Wohin eine Adresse führt, die nur als Text dasteht. */
    fun linkTarget(address: String): String = when {
        address.startsWith("http", ignoreCase = true) && "://" in address -> address
        address.startsWith("www.", ignoreCase = true) -> "https://$address"
        else -> "mailto:$address"
    }

    private fun escape(text: String) = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")

    private const val MIN_ABOVE = 20
    private const val MIN_BELOW = 120
    private const val WEB = "(?:https?://|\\bwww\\.)[^\\s<>\"]+[^\\s<>\".,;:!?)\\]']"
    val WEB_ADDRESS = Regex(WEB, RegexOption.IGNORE_CASE)

    // Begrenzte Längen: Ein langer Text ohne Leerzeichen darf hier nicht hängen bleiben.
    private val ADDRESS = Regex("$WEB|\\b[\\w.+-]{1,64}@[\\w-]{1,63}(?:\\.[\\w-]{1,63}){1,8}", RegexOption.IGNORE_CASE)
    private val QUOTE_LINES = listOf(
        "^>",
        "^-{2,}\\s*(Original Message|Forwarded message|Izvirno sporo[čc]ilo|Posredovano sporo[čc]ilo|Urspr(?:ü|ue)ngliche Nachricht|Weitergeleitete Nachricht)",
        "^_{10,}$",
        "^(On|Dne|V|Am|Le) .{0,160}(wrote|napisal|napisala|zapisal|zapisala|schrieb)[^:]{0,6}:\\s*$",
        "^Am (?=.*\\d{1,2}[:.]\\d{2}).{0,160}\\bschrieb\\b.{0,160}:\\s*$",
        "^From:\\s.+$",
        "^Od:\\s.+$",
    ).map { Regex(it, RegexOption.IGNORE_CASE) }
    private val GERMAN_FROM = Regex("^\\*?Von:\\*?\\s.+", RegexOption.IGNORE_CASE)
    private val GERMAN_SENT = Regex("^\\*?(Gesendet|Datum):", RegexOption.IGNORE_CASE)
}
