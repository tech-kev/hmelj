package com.hmelj.app.ui.mail

import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.data.mail.PlainText
import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode

/** Farben und Schrift, mit denen eine Mail gezeigt wird, als CSS-Werte. */
data class MailStyle(val text: String, val dim: String, val link: String, val line: String, val chip: String = "#EEF1F7")

/**
 * Macht aus dem HTML einer Mail das Dokument für die Webansicht.
 *
 * Schutz in drei Lagen: Hier fliegt alles heraus, was laufen oder nachladen könnte. Die
 * Regel im Kopf (CSP) verbietet es noch einmal. Und in der Webansicht ist JavaScript
 * ganz ausgeschaltet, siehe [MailWebView].
 */
object MailDocument {
    /** Unter dieser Adresse liefert die App eingebettete Bilder. Es gibt sie im Netz nicht. */
    const val INLINE_BASE = "https://inline.hmelj.invalid/"

    /** Davor setzt der Server jede Adresse, die beim Anzeigen etwas laden würde. */
    const val REMOTE = "hmelj-remote:"

    /** @param openQuotes Zitate gleich aufklappen, für die Suche in der Mail. */
    fun build(html: String, style: MailStyle, images: ImagePermission, openQuotes: Boolean = false): String {
        val mail = Jsoup.parse(release(html, images))
        clean(mail)
        hideBlocked(mail)
        keepProportions(mail)
        linkBareAddresses(mail.body())
        foldQuotes(mail.body(), openQuotes)
        val styles = mail.select("style").joinToString("") { it.outerHtml() }
        mail.select("style").remove()
        // Hintergrund und Schrift stehen oft am <body> der Mail, deshalb wird er ein <div>.
        val body = mail.body().tagName("div").attr("id", "hmelj-mail")
        return "<!DOCTYPE html><html><head><meta charset=\"utf-8\">" +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src ${sources(images)}; " +
            "form-action 'none'; base-uri 'none'\">" +
            "<meta name=\"referrer\" content=\"no-referrer\">" +
            // Sonst fragt Chromium die Namen aller Linkziele schon beim Anzeigen ab.
            "<meta http-equiv=\"x-dns-prefetch-control\" content=\"off\">" +
            // Ohne initial-scale: Mit ihm verkleinert Android zu breite Mails nicht mehr (loadWithOverviewMode).
            "<meta name=\"viewport\" content=\"width=device-width\">" +
            "<style>${baseCss(style)}</style>$styles<style>$FIT_CSS</style></head><body>${body.outerHtml()}</body></html>"
    }

    /** Der Anfang einer sehr langen Mail, der sich sofort zeigen lässt, während das Ganze noch entsteht. */
    fun beginning(html: String): String {
        // Gestaltung am Anfang kann allein schon länger sein als der gezeigte Teil.
        val text = StringBuilder()
        var at = 0
        while (at < html.length && text.length < BEGINNING) {
            val style = html.indexOf("<style", at, ignoreCase = true).takeIf { it >= 0 } ?: html.length
            text.append(html, at, minOf(style, at + BEGINNING))
            at = html.indexOf("</style>", style, ignoreCase = true).takeIf { it >= 0 }?.plus("</style>".length) ?: html.length
        }
        if (text.length > BEGINNING) text.setLength(BEGINNING)
        // Kein halbes Element am Ende.
        val open = text.lastIndexOf("<")
        if (open > text.lastIndexOf(">")) text.setLength(open)
        return text.toString()
    }

    /** Wie viele Bilder diese Erlaubnis nicht lädt. */
    fun blocked(html: String, images: ImagePermission): Int =
        ADDRESS.findAll(html).filterNot { allowed(it, images) }.mapTo(HashSet()) { it.value }.size

    /** Nimmt die Sperre von den Adressen, die laden dürfen. Alle anderen behalten sie. */
    private fun release(html: String, images: ImagePermission): String = when {
        images.all -> html.replace(REMOTE, "")
        images.domains.isEmpty() || REMOTE !in html -> html
        else -> ADDRESS.replace(html) { if (allowed(it, images)) it.value.removePrefix(REMOTE) else it.value }
    }

    private fun allowed(address: MatchResult, images: ImagePermission): Boolean {
        val authority = address.groupValues[1]
        // Zugangsdaten vor dem Rechner („vertraut.de@boese.de“) entfernt der Server. Steht hier doch ein @, stimmt etwas nicht.
        return images.all || ('@' !in authority && images.allows(authority.substringBefore(':')))
    }

    private fun sources(images: ImagePermission): String =
        if (images.all) "data: https: http:" else "data: $INLINE_BASE" + images.domains.joinToString("") { " https://$it:* https://*.$it:* http://$it:* http://*.$it:*" }

    private fun clean(mail: Document) {
        mail.select("script, noscript, iframe, frame, frameset, object, embed, applet, base, link, meta, template, audio, video, svg script, dialog").remove()
        mail.select("form").unwrap()
        for (element in mail.allElements) {
            for (attribute in element.attributes().toList()) {
                val name = attribute.key.lowercase()
                val value = attribute.value.filterNot { it.isWhitespace() || it.isISOControl() }.lowercase()
                if (name.startsWith("on") || name == "srcdoc" || name == "ping" || name == "autofocus" ||
                    (name in LINKS && (value.startsWith("javascript:") || value.startsWith("vbscript:")))
                ) {
                    element.removeAttr(attribute.key)
                }
            }
        }
        for (image in mail.select("img[src^=cid:]")) {
            image.attr("src", INLINE_BASE + image.attr("src").removePrefix("cid:"))
        }
    }

    /**
     * Statt eines gesperrten Bildes steht sein Alternativtext da. Das Bild selbst zeigte davor
     * das Zeichen für ein kaputtes. Ohne Adresse und Text bleibt es unsichtbar.
     */
    private fun hideBlocked(mail: Document) {
        for (image in mail.select("img[src^=$REMOTE]")) {
            val text = image.attr("alt").trim()
            if (text.isEmpty() || unseen(image)) {
                image.removeAttr("src").removeAttr("srcset").attr("alt", "")
            } else {
                // Die Klassen der Mail bleiben: Mit ihnen blendet sie manches nur auf dem Handy aus.
                image.replaceWith(Element("span").attr("class", "${image.className()} $ALT".trim()).text(text))
            }
        }
    }

    /** Zählbilder und Verstecktes hat der Absender nicht zum Lesen gedacht. */
    private fun unseen(image: Element): Boolean {
        val style = rules(image)
        return image.hasAttr("hidden") || style["display"] == "none" || style["visibility"] == "hidden" ||
            listOf("width", "height").any { name -> pixels(style[name] ?: image.attr(name))?.let { it.toDouble() <= 2 } == true }
    }

    private fun rules(element: Element): Map<String, String> =
        element.attr("style").split(';').filter { ':' in it }.associate { it.substringBefore(':').trim().lowercase() to it.substringAfter(':').substringBefore('!').trim().lowercase() }

    /**
     * Die Maße, die der Absender nennt, gelten auch dann, wenn das Bild schmaler gezeigt wird.
     * Ein gestrecktes Abstandsbild würde sonst so hoch, wie es breit ist.
     */
    private fun keepProportions(mail: Document) {
        for (image in mail.select("img")) {
            val style = rules(image)
            val height = pixels(style["height"] ?: image.attr("height")) ?: continue
            val width = pixels(style["width"] ?: image.attr("width"))
            val extra = if (width != null && width.toDouble() > 0 && height.toDouble() > 0) "aspect-ratio:$width/$height!important" else "height:${height}px!important;object-fit:contain"
            image.attr("style", listOf(image.attr("style").trim().trimEnd(';'), extra).filter { it.isNotEmpty() }.joinToString(";"))
        }
    }

    /** „300“ oder „300px“. Alles andere (Prozent, auto) ist kein festes Maß. */
    private fun pixels(value: String): String? = PIXELS.matchEntire(value.trim())?.groupValues?.get(1)

    /** Eine Webadresse, die nur als Text dasteht, wird zum Link. */
    private fun linkBareAddresses(body: Element) {
        val parents = LinkedHashSet<Element>()
        body.traverse { node, _ -> if (node is TextNode && PlainText.WEB_ADDRESS.containsMatchIn(node.wholeText)) node.parent()?.let(parents::add) }
        for (parent in parents) {
            if (generateSequence(parent) { it.parent() }.any { it.normalName() in NOT_LINKED }) continue
            // In einem Zug: Jeder Link, der einzeln zwischen Tausende käme, würde alle dahinter verschieben.
            val children = parent.childNodes().flatMap { if (it is TextNode) linked(it) else listOf(it) }
            parent.empty()
            parent.appendChildren(children)
        }
    }

    private fun linked(node: TextNode): List<Node> {
        val text = node.wholeText
        var at = 0
        val parts = ArrayList<Node>()
        for (match in PlainText.WEB_ADDRESS.findAll(text)) {
            if (match.range.first > at) parts += TextNode(text.substring(at, match.range.first))
            parts.add(Element("a").attr("href", PlainText.linkTarget(match.value)).text(match.value))
            at = match.range.last + 1
        }
        if (parts.isEmpty()) return listOf(node)
        if (at < text.length) parts += TextNode(text.substring(at))
        return parts
    }

    /**
     * Den Verlauf am Ende einer Antwort zuklappen. Welche Teile das sind, hat der Server
     * gekennzeichnet (server/quoteCollapse.js). Auf- und zuklappen geht ohne Skript über
     * ein verstecktes Ankreuzfeld.
     */
    private fun foldQuotes(body: Element, open: Boolean) {
        val toggles = body.select(".$TOGGLE")
        val quoted = body.select(".$QUOTED")
        for (element in quoted) {
            val kept = element.attr("style").split(';').filterNot { it.substringBefore(':').trim().equals("display", ignoreCase = true) }.joinToString(";")
            if (kept.isBlank()) element.removeAttr("style") else element.attr("style", kept)
        }
        val place = toggles.firstOrNull() ?: quoted.firstOrNull()
        if (place != null && quoted.any { it.text().isNotBlank() || it.select("img").isNotEmpty() }) {
            val label = Element("label").addClass("hmelj-quote")
            label.appendElement("input").attr("type", "checkbox").attr("id", "hmelj-quotes").also { if (open) it.attr("checked", "") }
            label.append(QUOTE_ICON)
            label.appendElement("span").text("Zitat zeigen")
            label.appendElement("span").text("Zitat ausblenden")
            place.before(label)
        }
        toggles.remove()
    }

    private fun baseCss(style: MailStyle) =
        "html{-webkit-text-size-adjust:100%}" +
            "body{margin:0;color:${style.text};background:transparent;font:16px/1.5 system-ui,sans-serif;overflow-wrap:break-word}" +
            "#hmelj-mail>:first-child{margin-top:0}a{color:${style.link}}pre{white-space:pre-wrap;font-family:inherit;margin:0}pre a{overflow-wrap:anywhere}" +
            "blockquote{margin:8px 0;padding-left:12px;border-left:3px solid ${style.line}}" +
            ".hmelj-quote{display:table;margin:12px 0!important;padding:6px 16px;border-radius:12px;" +
            "background:${style.chip};color:${style.text};font:500 14px/28px system-ui,sans-serif}" +
            ".hmelj-quote>svg{vertical-align:middle;margin-right:8px;color:${style.dim}}.hmelj-quote>input{position:absolute;opacity:0;width:1px;height:1px;margin:0}.hmelj-quote:focus-within{outline:2px solid ${style.link}}" +
            ".hmelj-quote>input:not(:checked)~span+span,.hmelj-quote>input:checked~svg+span{display:none}" +
            // Um Bilder herum setzen Mails Schrift und Zeile gern auf null.
            ".$ALT{color:${style.dim}!important;font:14px/20px system-ui,sans-serif!important}" +
            // Kennt die Webansicht :has nicht, bleiben Zitate offen.
            "body:has(#hmelj-quotes:not(:checked)) .$QUOTED{display:none!important}"

    // Nach den Regeln der Mail: Feste Breiten fügen sich, was trotzdem breiter ist, verkleinert die Webansicht.
    private const val FIT_CSS =
        "img{max-width:100%!important;height:auto!important}table{max-width:100%!important}#hmelj-mail{margin:0!important;min-width:0!important}"

    /** Dasselbe wie ic_quote. */
    private const val QUOTE_ICON = "<svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" " +
        "stroke-linejoin=\"round\"><path d=\"M5 11h4v6H4v-5c0-3 1-5 4-6M15 11h4v6h-5v-5c0-3 1-5 4-6\"></path></svg>"

    private const val BEGINNING = 60_000
    private const val QUOTED = "hmelj-quoted"
    private const val TOGGLE = "hmelj-quote-toggle"
    private const val ALT = "hmelj-alt"
    private val PIXELS = Regex("(\\d{1,5}(?:\\.\\d+)?)(?:px)?")
    private val ADDRESS = Regex(REMOTE + "https?://([^/?#\\\\\"'<>()&\\s]+)[^\"'<>()\\s]*")
    private val LINKS = setOf("href", "src", "action", "formaction", "xlink:href", "background", "poster")
    private val NOT_LINKED = setOf("a", "style", "textarea", "button", "title")
}
