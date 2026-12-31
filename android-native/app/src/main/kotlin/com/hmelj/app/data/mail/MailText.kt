package com.hmelj.app.data.mail

import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode
import org.jsoup.select.NodeVisitor

/** Der lesbare Text einer HTML-Mail, für Suche und Vorschau. */
object MailText {
    fun of(html: String): String {
        val body = Jsoup.parse(html).body()
        body.select("style, script, head, title, [hidden]").remove()
        val out = StringBuilder()
        body.traverse(object : NodeVisitor {
            override fun head(node: Node, depth: Int) {
                when {
                    node is TextNode -> out.append(node.wholeText)
                    node is Element && (node.isBlock || node.normalName() in BREAKS) -> out.append(' ')
                }
            }

            override fun tail(node: Node, depth: Int) {
                if (node is Element && (node.isBlock || node.normalName() in BREAKS)) out.append(' ')
            }
        })
        return out.replace(INVISIBLE, "").replace(SPACES, " ").trim()
    }

    private val BREAKS = setOf("br", "td", "th", "li")

    // Füllzeichen, mit denen Newsletter ihre Vorschau verlängern.
    private val INVISIBLE = Regex("[\\u00AD\\u034F\\u200B-\\u200F\\u2060\\uFEFF]")
    private val SPACES = Regex("[\\s\\u00A0]+")
}
