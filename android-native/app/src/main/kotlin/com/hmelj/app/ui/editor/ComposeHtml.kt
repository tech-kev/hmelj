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
    /** Die Schrift, die am Desktop für den eigenen Text eingestellt ist, als CSS. */
    val bodyStyle: String? = null,
)

/** Setzt sie zusammen und trennt sie wieder, mit denselben Kästen wie das Web (public/js/compose.js). */
object ComposeHtml {
    const val BODY_CLASS = "compose-body"
    private const val SIGNATURE_CLASS = "signature-wrap"
    private const val QUOTE_CLASS = "quoted-block"

    /** Die Signatur gehört in den Kasten des eigenen Textes. Nur dort findet sie der Desktop wieder, sonst setzt er eine zweite dazu. */
    fun join(parts: ComposeParts): String {
        val style = parts.bodyStyle?.takeIf { it.isNotBlank() }?.let { " style=\"${it.replace("&", "&amp;").replace("\"", "&quot;")}\"" }.orEmpty()
        val own = "<div class=\"$BODY_CLASS\"$style>${parts.body}${parts.signature.orEmpty()}</div>"
        return if (parts.quoteAbove) parts.quote.orEmpty() + own else own + parts.quote.orEmpty()
    }

    fun split(html: String): ComposeParts {
        // Erst das Zitat: Darin kann selbst eine Signatur stehen, die zum Zitat gehört.
        val quote = findBox(html, QUOTE_CLASS)
        val rest = if (quote == null) html else html.removeRange(quote)
        val signature = findBox(rest, SIGNATURE_CLASS)
        val body = (if (signature == null) rest else rest.removeRange(signature)).trim()
        val above = quote != null && html.substring(0, quote.first).isBlank() && html.substring(quote.last + 1).isNotBlank()
        // Zwischen einem Zitat oben und dem Text setzt der Desktop eine leere Zeile.
        val own = if (above) body.removePrefix("<br>").trim() else body
        val box = findBox(own, BODY_CLASS)?.takeIf { it.first == 0 && it.last == own.lastIndex }
        return ComposeParts(
            body = if (box == null) own else own.substring(own.indexOf('>') + 1, own.lastIndexOf("</").coerceAtLeast(own.indexOf('>') + 1)),
            signature = signature?.let(rest::substring),
            quote = quote?.let(html::substring),
            quoteAbove = above,
            bodyStyle = if (box == null) null else STYLE.find(own.substring(0, own.indexOf('>')))?.let { it.groupValues[1] + it.groupValues[2] }
                ?.replace("&quot;", "\"")?.replace("&#39;", "'")?.replace("&amp;", "&")?.ifBlank { null },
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
    private val STYLE = Regex("\\bstyle\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", RegexOption.IGNORE_CASE)
}
