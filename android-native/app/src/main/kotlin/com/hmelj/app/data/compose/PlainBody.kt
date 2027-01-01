package com.hmelj.app.data.compose

import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode

/** Die reine Textfassung einer geschriebenen Mail, für Programme ohne HTML. */
object PlainBody {
    fun of(html: String): String {
        val out = StringBuilder()
        Jsoup.parseBodyFragment(html).body().childNodes().forEach { write(it, out, pre = false) }
        return out.toString().replace('\u00A0', ' ').lines().joinToString("\n") { it.trimEnd() }.replace(MANY_LINES, "\n\n\n").trim('\n')
    }

    private fun write(node: Node, out: StringBuilder, pre: Boolean) {
        if (node is TextNode) {
            if (pre) return out.append(node.wholeText).let { }
            val text = node.wholeText.replace(SPACES, " ")
            out.append(if (out.isEmpty() || out.last().let { it == '\n' || it == ' ' }) text.removePrefix(" ") else text)
            return
        }
        val element = node as? Element ?: return
        val tag = element.normalName()
        when {
            tag in SKIP -> Unit
            tag == "br" -> out.append('\n')
            tag == "blockquote" -> {
                line(out)
                val inner = StringBuilder()
                element.childNodes().forEach { write(it, inner, pre) }
                inner.toString().trim('\n').lines().forEach { out.append(if (it.startsWith(">")) ">" else "> ").append(it).append('\n') }
            }
            tag == "tr" -> {
                line(out)
                out.append(element.children().joinToString("\t") { it.text() }.trim()).append('\n')
            }
            element.isBlock -> {
                line(out)
                val start = out.length
                if (tag == "li") out.append(if (element.parent()?.normalName() == "ol") "${element.elementSiblingIndex() + 1}. " else "- ")
                element.childNodes().forEach { write(it, out, pre || tag == "pre") }
                // Ein <br> allein hält nur eine leere Zeile offen.
                if (element.childrenSize() == 1 && element.child(0).normalName() == "br" && element.text().isBlank()) out.setLength(start + 1)
                line(out, always = out.length == start)
                if (tag == "p") out.append('\n')
            }
            else -> element.childNodes().forEach { write(it, out, pre) }
        }
    }

    private fun line(out: StringBuilder, always: Boolean = false) {
        if (always || (out.isNotEmpty() && out.last() != '\n')) out.append('\n')
    }

    private val SKIP = setOf("style", "script", "head", "title", "template")
    private val SPACES = Regex("[ \\t\\r\\n]+")
    private val MANY_LINES = Regex("\n{4,}")
}
