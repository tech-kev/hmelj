package com.hmelj.app.data.compose

import org.jsoup.Jsoup
import org.jsoup.nodes.Comment
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element

/**
 * Macht aus dem HTML einer fremden Mail etwas, das in der eigenen stehen darf, wie
 * public/js/mailHtml.js. Was hmelj nur zum Lesen hineinschrieb, kommt wieder heraus: die
 * Sperre vor Adressen aus dem Netz und das Zuklappen von Zitaten. Sonst bekäme der
 * Empfänger tote Bilder und unsichtbaren Text.
 */
object QuoteHtml {
    /** Davor setzt der Server jede Adresse, die beim Anzeigen etwas laden würde. */
    private const val REMOTE = "hmelj-remote:"

    /** @param wrap Behält Schrift und Farben, die am `<body>` der Mail standen, an einem Kasten. */
    fun clean(html: String, wrap: Boolean = false): String {
        val document = Jsoup.parse(html.replace(REMOTE, "", ignoreCase = true))
        document.outputSettings(Document.OutputSettings().prettyPrint(false))
        inlineStyles(document)
        val body = document.body()
        unfold(body)
        scrub(body)
        val look = if (wrap) lookOf(body) else ""
        val inner = body.html()
        return if (look.isEmpty()) inner else "<div style=\"${escapeHtml(look)}\">$inner</div>"
    }

    /** Zum Ansehen beim Schreiben: Was aus dem Netz käme, bekommt die Sperre wieder. In der Mail selbst steht sie nie. */
    fun forDisplay(html: String): String {
        val document = Jsoup.parse(CSS_ADDRESS.replace(html) { "url(${it.groupValues[1]}$REMOTE" })
        document.outputSettings(Document.OutputSettings().prettyPrint(false))
        for (name in LOADING) for (element in document.select("[$name]")) {
            val address = element.attr(name).trim()
            if (name == "srcset") element.removeAttr(name)
            else if (WEB.containsMatchIn(address)) element.attr(name, REMOTE + if (address.startsWith("//")) "https:$address" else address)
        }
        return document.body().html()
    }

    private val LOADING = listOf("src", "srcset", "background", "poster")
    private val WEB = Regex("^(?:https?:)?//", RegexOption.IGNORE_CASE)
    private val CSS_ADDRESS = Regex("url\\(\\s*(&quot;|['\"]?)(?=(?:https?:)?//)", RegexOption.IGNORE_CASE)

    private fun unfold(body: Element) {
        body.select(".hmelj-quote-toggle").remove()
        for (element in body.select(".hmelj-quoted, .hmelj-quote-shown")) {
            element.removeClass("hmelj-quoted").removeClass("hmelj-quote-shown")
            setStyle(element, declarations(element.attr("style")).filterNot { it.name == "display" })
        }
    }

    private fun scrub(body: Element) {
        body.select(DROP).remove()
        body.select(UNWRAP).unwrap()
        body.allElements.flatMap { element -> element.childNodes().filterIsInstance<Comment>() }.forEach { it.remove() }
        for (element in body.allElements) {
            for (attribute in element.attributes().toList()) {
                val name = attribute.key.lowercase()
                when {
                    name.startsWith("on") || name in DROP_ATTRIBUTES || name.startsWith("data-") -> element.removeAttr(attribute.key)
                    name in ADDRESSES && dangerous(attribute.value) -> element.removeAttr(attribute.key)
                    name == "class" -> element.classNames().filter(KEEP_CLASS::matches).let { if (it.isEmpty()) element.removeAttr("class") else element.attr("class", it.joinToString(" ")) }
                    name == "style" -> setStyle(element, declarations(attribute.value).filter(::allowed))
                }
            }
        }
    }

    private fun dangerous(value: String): Boolean {
        val address = value.filterNot { it <= ' ' }.lowercase()
        return SCRIPTS.any(address::startsWith) || (address.startsWith("data:") && (!address.startsWith("data:image/") || address.startsWith("data:image/svg")))
    }

    private fun lookOf(body: Element): String {
        val own = declarations(body.attr("style")).filter { FOR_WRAPPER.containsMatchIn(it.name) }
        val ground = body.attr("bgcolor").takeIf { it.isNotBlank() && own.none { rule -> rule.name.startsWith("background") } }?.let { Rule("background-color", it, false) }
        return (own + listOfNotNull(ground)).joinToString(";") { "${it.name}:${it.value}" }
    }

    // Stilregeln

    private data class Rule(val name: String, val value: String, val important: Boolean)
    private class Weighted(val rule: Rule, val weight: Int, val order: Int)

    /** Schreibt `<style>` an die Elemente, für die es gilt: Viele Mailprogramme werfen es sonst weg. */
    private fun inlineStyles(document: Document) {
        val css = document.select("style").filter { ALL_MEDIA.matches(it.attr("media")) }.joinToString("\n") { it.data() }
        document.select("style").remove()
        if (css.isBlank() || css.length > MAX_CSS) return
        val matched = LinkedHashMap<Element, MutableList<Weighted>>()
        var order = 0
        for ((selectors, rules) in rulesOf(css).take(MAX_RULES)) {
            order++
            for (selector in selectors.split(',').map { it.trim() }.filter { it.isNotEmpty() && ':' !in it }) {
                // Was die Bibliothek nicht kennt, gilt eben nicht.
                val hits = runCatching { document.select(selector) }.getOrNull() ?: continue
                for (element in hits) matched.getOrPut(element, ::ArrayList) += rules.map { Weighted(it, weight(selector), order) }
            }
        }
        for ((element, rules) in matched) {
            val sorted = rules.sortedWith(compareBy({ it.weight }, { it.order })).map { it.rule }
            val own = declarations(element.attr("style"))
            setStyle(element, sorted.filterNot { it.important } + own.filterNot { it.important } + sorted.filter { it.important } + own.filter { it.important })
        }
    }

    /** Nur gewöhnliche Regeln. Alles mit @ bleibt weg, auch samt Inhalt. */
    private fun rulesOf(raw: String): List<Pair<String, List<Rule>>> {
        val css = raw.replace(CSS_COMMENT, " ").replace("<!--", " ").replace("-->", " ")
        val out = ArrayList<Pair<String, List<Rule>>>()
        var at = 0
        while (at < css.length) {
            val open = css.indexOf('{', at).takeIf { it >= 0 } ?: break
            val head = css.substring(at, open).substringAfterLast(';').trim()
            var depth = 1
            var end = open + 1
            while (end < css.length && depth > 0) {
                if (css[end] == '{') depth++ else if (css[end] == '}') depth--
                end++
            }
            if (!head.startsWith("@") && head.isNotEmpty()) out += head to declarations(css.substring(open + 1, (end - 1).coerceAtLeast(open + 1))).filter(::allowed)
            at = end
        }
        return out
    }

    private fun weight(selector: String): Int =
        selector.count { it == '#' } * 10_000 + selector.count { it == '.' || it == '[' } * 100 + ELEMENT.findAll(selector.replace(Regex("\\[[^]]*]"), " ")).count()

    /** Ein `;` in Klammern oder Anführungszeichen trennt nicht, zum Beispiel in `url(data:image/png;base64,…)`. */
    private fun declarations(style: String): List<Rule> {
        val parts = ArrayList<String>()
        val part = StringBuilder()
        var depth = 0
        var quote: Char? = null
        for (c in style) {
            when {
                quote != null -> if (c == quote) quote = null
                c == '"' || c == '\'' -> quote = c
                c == '(' -> depth++
                c == ')' -> depth--
            }
            if (c == ';' && quote == null && depth <= 0) {
                parts += part.toString()
                part.clear()
            } else {
                part.append(c)
            }
        }
        parts += part.toString()
        return parts.mapNotNull { one ->
            val name = one.substringBefore(':', "").trim().lowercase().ifEmpty { return@mapNotNull null }
            val value = one.substringAfter(':').trim().ifEmpty { return@mapNotNull null }
            Rule(name, value.replace(IMPORTANT, "").trim(), IMPORTANT.containsMatchIn(value))
        }
    }

    private fun setStyle(element: Element, rules: List<Rule>) {
        // Die letzte Angabe gewinnt, an ihrer Stelle in der Reihenfolge.
        val last = LinkedHashMap<String, String>()
        for (rule in rules) {
            last.remove(rule.name)
            last[rule.name] = rule.value
        }
        if (last.isEmpty()) element.removeAttr("style") else element.attr("style", last.entries.joinToString(";") { "${it.key}:${it.value}" })
    }

    private fun allowed(rule: Rule): Boolean = when {
        rule.name.startsWith("--") || "var(" in rule.value || "expression(" in rule.value.lowercase() -> false
        rule.name == "position" -> !Regex("fixed|sticky", RegexOption.IGNORE_CASE).containsMatchIn(rule.value)
        else -> !FORBIDDEN.containsMatchIn(rule.name) && !Regex("javascript:", RegexOption.IGNORE_CASE).containsMatchIn(rule.value)
    }

    private const val MAX_CSS = 400_000
    private const val MAX_RULES = 2_000
    private const val DROP = "style, link, meta, base, title, script, noscript, template, iframe, frame, frameset, object, embed, applet, svg, math, audio, video, canvas, dialog, " +
        "xmp, plaintext, noembed, noframes, textarea, select, datalist, input"
    private const val UNWRAP = "form, button, label, fieldset, legend, output, details, summary, slot"
    private val DROP_ATTRIBUTES = setOf(
        "id", "contenteditable", "tabindex", "accesskey", "autofocus", "srcdoc", "slot", "is", "nonce", "popover", "popovertarget", "popovertargetaction", "inert", "form",
        "formaction", "ping", "part", "exportparts",
    )
    private val ADDRESSES = setOf("href", "src", "background", "action", "cite", "longdesc", "xlink:href", "poster", "lowsrc", "dynsrc")
    private val SCRIPTS = listOf("javascript:", "vbscript:", "livescript:", "mocha:")
    private val KEEP_CLASS = Regex(
        "compose-body|quoted-block|quote-header|signature-wrap|signature|gmail_[\\w-]+|moz-(?:cite-prefix|signature|quote-pre|txt-\\w+)|yahoo_quoted|Mso\\w+|WordSection\\d+|Apple-[\\w-]+",
    )
    private val FORBIDDEN = Regex("^(?:-(?:webkit|moz|ms)-)?(?:animation|transition|user-select|user-modify|pointer-events|view-transition|app-region|behavior|binding)\\b")
    private val FOR_WRAPPER = Regex("^(?:color|font|line-height|letter-spacing|word-|text-|white-space|direction|background)")
    private val ALL_MEDIA = Regex("^\\s*(?:all|screen)?\\s*(?:,.*)?$", RegexOption.IGNORE_CASE)
    private val CSS_COMMENT = Regex("/\\*[\\s\\S]*?\\*/")
    private val IMPORTANT = Regex("!\\s*important", RegexOption.IGNORE_CASE)
    private val ELEMENT = Regex("(?<![.#\\w-])[a-zA-Z][\\w-]*")
}
