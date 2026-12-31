package com.hmelj.app.ui.editor

import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode

/** Übersetzt zwischen dem Text im Editor und dem HTML der Mail. */
object RichHtml {
    /** Wie im Web (public/js/compose.js, QUOTE_STYLE): Beim Empfänger gibt es unser CSS nicht. */
    private const val QUOTE_STYLE = "margin:0 0 0 8px;padding-left:10px;border-left:2px solid #8ab4f8;color:inherit"

    fun write(text: RichText): String = buildString {
        var open = Block.TEXT
        for (paragraph in text.paragraphs) {
            if (paragraph.block != open) {
                append(closing(open))
                append(opening(paragraph.block))
                open = paragraph.block
            }
            val tag = if (open == Block.BULLET || open == Block.NUMBER) "li" else "div"
            append("<$tag>")
            if (paragraph.text.isEmpty()) append("<br>") else append(write(paragraph))
            append("</$tag>")
        }
        append(closing(open))
    }

    private fun opening(block: Block) = when (block) {
        Block.TEXT -> ""
        Block.BULLET -> "<ul>"
        Block.NUMBER -> "<ol>"
        Block.QUOTE -> "<blockquote style=\"$QUOTE_STYLE\">"
    }

    private fun closing(block: Block) = when (block) {
        Block.TEXT -> ""
        Block.BULLET -> "</ul>"
        Block.NUMBER -> "</ol>"
        Block.QUOTE -> "</blockquote>"
    }

    private fun write(paragraph: Paragraph) = buildString {
        val text = keepSpaces(paragraph.text)
        var start = 0
        for (run in paragraph.runs) {
            append(write(run, text.substring(start, start + run.text.length)))
            start += run.text.length
        }
    }

    /** Leerzeichen am Rand und das zweite hintereinander fielen beim Empfänger weg. */
    private fun keepSpaces(text: String) = buildString {
        for ((i, c) in text.withIndex()) {
            append(if (c == ' ' && (i == 0 || i == text.lastIndex || this[i - 1] == ' ')) '\u00A0' else c)
        }
    }

    private fun write(run: Run, text: String): String {
        var html = escape(text)
        if (Inline.UNDERLINE in run.styles) html = "<u>$html</u>"
        if (Inline.ITALIC in run.styles) html = "<i>$html</i>"
        if (Inline.BOLD in run.styles) html = "<b>$html</b>"
        if (run.link != null) html = "<a href=\"${escape(run.link)}\">$html</a>"
        return html
    }

    private fun escape(text: String) = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
        .replace("\u00A0", "&nbsp;")

    fun read(html: String): RichText = Reader().read(Jsoup.parseBodyFragment(html).body())

    /** Ginge beim Lesen in den Editor etwas verloren? Dann fragt die App, bevor sie es verwirft. */
    fun losesFormatting(html: String): Boolean {
        val body = Jsoup.parseBodyFragment(html).body()
        return body.select("*").drop(1).any { element ->
            element.normalName() !in KNOWN_TAGS ||
                // Verschachtelte Listen und Zitate macht der Editor flach.
                (element.normalName() in CONTAINERS && element.parents().any { it.normalName() in CONTAINERS }) ||
                // Die Standardschrift vom Desktop trägt der äußere Kasten, sie ist kein Teil des Textes.
                (!element.hasClass(ComposeHtml.BODY_CLASS) && element.normalName() != "blockquote" && hasForeignStyle(element))
        }
    }

    private fun hasForeignStyle(element: Element) = listOf("color", "face", "size", "align", "bgcolor").any(element::hasAttr) ||
        styleOf(element).any { (name, value) -> name !in KNOWN_STYLES && value !in HARMLESS }

    private fun styleOf(element: Element): Map<String, String> = element.attr("style").split(';').mapNotNull { rule ->
        val (name, value) = rule.split(':', limit = 2).takeIf { it.size == 2 } ?: return@mapNotNull null
        name.trim().lowercase() to value.trim().lowercase()
    }.toMap()

    private class Reader {
        private val done = mutableListOf<Paragraph>()
        private var runs = mutableListOf<Run>()
        private var block = Block.TEXT

        /** Ein Absatz ist offen, auch wenn er noch leer ist. */
        private var open = false

        fun read(body: Element): RichText {
            visitChildren(body, emptySet(), null, pre = false)
            if (open) finish()
            return RichText(done.ifEmpty { mutableListOf(Paragraph()) })
        }

        private fun visit(node: Node, styles: Set<Inline>, link: String?, pre: Boolean) {
            when (node) {
                is TextNode -> text(node.wholeText, styles, link, pre)
                is Element -> element(node, styles, link, pre)
            }
        }

        private fun visitChildren(element: Element, styles: Set<Inline>, link: String?, pre: Boolean) =
            element.childNodes().forEach { visit(it, styles, link, pre) }

        private fun element(element: Element, styles: Set<Inline>, link: String?, pre: Boolean) {
            when (val tag = element.normalName()) {
                "script", "style", "head", "title" -> Unit
                // Ein <br> am Ende eines Kastens hält ihn nur offen, sonst beginnt es eine neue Zeile.
                "br" -> {
                    open = true
                    if (element.nextSibling() != null || element.parent()?.isBlock != true) finish()
                }
                "ul", "ol", "blockquote" -> {
                    if (open) finish()
                    val outer = block
                    block = when (tag) {
                        "ul" -> Block.BULLET
                        "ol" -> Block.NUMBER
                        else -> Block.QUOTE
                    }
                    visitChildren(element, styles, link, pre)
                    if (open) finish()
                    block = outer
                }
                else -> {
                    val inner = styles + stylesOf(element)
                    val target = if (tag == "a") element.attr("href").ifBlank { null } ?: link else link
                    if (!element.isBlock) return visitChildren(element, inner, target, pre)
                    if (open) finish()
                    val before = done.size
                    visitChildren(element, inner, target, pre || tag == "pre")
                    if (open) finish() else if (done.size == before && element.childNodeSize() == 0) finish()
                }
            }
        }

        private fun stylesOf(element: Element): Set<Inline> {
            val css = styleOf(element)
            return buildSet {
                when (element.normalName()) {
                    "b", "strong" -> add(Inline.BOLD)
                    "i", "em" -> add(Inline.ITALIC)
                    "u", "ins" -> add(Inline.UNDERLINE)
                }
                val weight = css["font-weight"]
                if (weight == "bold" || (weight?.toIntOrNull() ?: 0) >= 600) add(Inline.BOLD)
                if (css["font-style"] == "italic") add(Inline.ITALIC)
                if ("underline" in (css["text-decoration"] ?: css["text-decoration-line"]).orEmpty()) add(Inline.UNDERLINE)
            }
        }

        private fun text(raw: String, styles: Set<Inline>, link: String?, pre: Boolean) {
            if (pre) {
                raw.split('\n').forEachIndexed { i, line ->
                    if (i > 0) finish()
                    add(line, styles, link)
                }
                return
            }
            var text = raw.replace(WHITESPACE, " ")
            // Leerraum zwischen den Elementen ist kein Text.
            if (runs.isEmpty() || runs.last().text.endsWith(' ')) text = text.removePrefix(" ")
            add(text, styles, link)
        }

        private fun add(text: String, styles: Set<Inline>, link: String?) {
            if (text.isEmpty()) return
            open = true
            val last = runs.lastOrNull()
            if (last != null && last.styles == styles && last.link == link) {
                runs[runs.lastIndex] = last.copy(text = last.text + text)
            } else {
                runs += Run(text, styles, link)
            }
        }

        private fun finish() {
            // Ein Leerzeichen am Ende zählt nur, wenn es als festes geschrieben war.
            val last = runs.lastOrNull()
            if (last != null && last.text.endsWith(' ')) {
                runs[runs.lastIndex] = last.copy(text = last.text.dropLast(1))
                if (runs.last().text.isEmpty()) runs.removeAt(runs.lastIndex)
            }
            done += Paragraph(block, runs.map { it.copy(text = it.text.replace('\u00A0', ' ')) })
            runs = mutableListOf()
            open = false
        }
    }

    private val WHITESPACE = Regex("[ \\t\\r\\n]+")
    private val CONTAINERS = setOf("ul", "ol", "blockquote")
    private val KNOWN_TAGS = CONTAINERS + setOf("div", "p", "br", "span", "b", "strong", "i", "em", "u", "ins", "a", "li")
    private val KNOWN_STYLES = setOf("font-weight", "font-style", "text-decoration", "text-decoration-line")
    private val HARMLESS = setOf("inherit", "initial", "normal")
}
