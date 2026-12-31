package com.hmelj.app.ui.editor

/**
 * Die drei Teile einer geschriebenen Mail. Bearbeitet wird nur der eigene Text. Signatur und
 * Zitat bleiben Zeichen für Zeichen, wie sie sind, denn sie enthalten Formatierung, die der
 * Editor nicht kennt.
 */
data class ComposeParts(
    val body: String,
    val signature: String? = null,
    val quote: String? = null,
    val quoteAbove: Boolean = false,
)

/** Setzt sie zusammen und trennt sie wieder, mit denselben Kästen wie das Web (public/js/compose.js). */
object ComposeHtml {
    const val BODY_CLASS = "compose-body"
    private const val SIGNATURE_CLASS = "signature-wrap"
    private const val QUOTE_CLASS = "quoted-block"

    fun join(parts: ComposeParts): String {
        val own = "<div class=\"$BODY_CLASS\">${parts.body}</div>" + parts.signature.orEmpty()
        return if (parts.quoteAbove) parts.quote.orEmpty() + own else own + parts.quote.orEmpty()
    }

    fun split(html: String): ComposeParts {
        // Erst das Zitat: Darin kann selbst eine Signatur stehen, die zum Zitat gehört.
        val quote = findBox(html, QUOTE_CLASS)
        val rest = if (quote == null) html else html.removeRange(quote)
        val signature = findBox(rest, SIGNATURE_CLASS)
        val body = (if (signature == null) rest else rest.removeRange(signature)).trim()
        val inner = findBox(body, BODY_CLASS)?.takeIf { it.first == 0 && it.last == body.lastIndex }?.let {
            body.substring(body.indexOf('>') + 1, body.lastIndexOf("</"))
        }
        return ComposeParts(
            body = inner ?: body,
            signature = signature?.let(rest::substring),
            quote = quote?.let(html::substring),
            quoteAbove = quote != null && html.substring(0, quote.first).isBlank() && html.substring(quote.last + 1).isNotBlank(),
        )
    }

    /** Der erste Kasten mit dieser Klasse von `<` bis `>`, ohne das HTML umzuschreiben. */
    private fun findBox(html: String, className: String): IntRange? {
        for (tag in TAG.findAll(html)) {
            if (tag.groupValues[1].isNotEmpty() || className !in classesOf(tag.groupValues[3])) continue
            val name = tag.groupValues[2]
            var depth = 0
            for (next in TAG.findAll(html, tag.range.first)) {
                if (!next.groupValues[2].equals(name, ignoreCase = true)) continue
                if (next.groupValues[1].isEmpty()) depth++ else depth--
                if (depth == 0) return tag.range.first..next.range.last
            }
            // Nicht geschlossen: Der Kasten reicht bis zum Ende.
            return tag.range.first..html.lastIndex
        }
        return null
    }

    private fun classesOf(attributes: String) = CLASS.find(attributes)?.let { it.groupValues[1] + it.groupValues[2] }.orEmpty().split(' ')

    // Kommentare überspringen, darin stehen bei Outlook halbe Tags. Attribute dürfen ein > in Anführungszeichen haben.
    private val TAG = Regex("<!--[\\s\\S]*?-->|<(/?)([a-zA-Z][a-zA-Z0-9]*)((?:\"[^\"]*\"|'[^']*'|[^'\">])*)>")
    private val CLASS = Regex("\\bclass\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", RegexOption.IGNORE_CASE)
}
