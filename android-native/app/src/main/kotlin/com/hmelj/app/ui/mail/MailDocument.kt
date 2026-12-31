package com.hmelj.app.ui.mail

import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element

/** Farben und Schrift, mit denen eine Mail gezeigt wird, als CSS-Werte. */
data class MailStyle(val text: String, val dim: String, val link: String, val line: String)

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

    fun build(html: String, style: MailStyle, allowImages: Boolean): String {
        val mail = Jsoup.parse(if (allowImages) html.replace(REMOTE, "") else html)
        clean(mail)
        collapseQuotes(mail.body())
        val styles = mail.select("style").joinToString("") { it.outerHtml() }
        mail.select("style").remove()
        // Hintergrund und Schrift stehen oft am <body> der Mail, deshalb wird er ein <div>.
        val body = mail.body().tagName("div").attr("id", "hmelj-mail")
        val images = if (allowImages) "data: https: http:" else "data: $INLINE_BASE"
        return "<!DOCTYPE html><html><head><meta charset=\"utf-8\">" +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src $images; " +
            "form-action 'none'; base-uri 'none'\">" +
            "<meta name=\"referrer\" content=\"no-referrer\">" +
            // Sonst fragt Chromium die Namen aller Linkziele schon beim Anzeigen ab.
            "<meta http-equiv=\"x-dns-prefetch-control\" content=\"off\">" +
            // Ohne initial-scale: Mit ihm verkleinert Android zu breite Mails nicht mehr (loadWithOverviewMode).
            "<meta name=\"viewport\" content=\"width=device-width\">" +
            "<style>${baseCss(style)}</style>$styles<style>$FIT_CSS</style></head><body>${body.outerHtml()}</body></html>"
    }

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
     * Den Verlauf am Ende einer Antwort zuklappen. `<details>` kann das ohne Skript.
     * Steht außer dem Zitat nichts in der Mail (Weiterleitung), bleibt es offen.
     */
    private fun collapseQuotes(body: Element) {
        val quote = body.select(QUOTES).firstOrNull() ?: return
        if (quote.text().isBlank()) return
        val own = body.text().length - quote.text().length
        if (own < MIN_OWN_TEXT) return
        val details = Element("details").addClass("hmelj-quote")
        val label = details.appendElement("summary")
        label.appendElement("span").text("Zitat zeigen")
        label.appendElement("span").text("Zitat ausblenden")
        quote.replaceWith(details)
        details.appendChild(quote)
    }

    private fun baseCss(style: MailStyle) =
        "html{-webkit-text-size-adjust:100%}" +
            "body{margin:0;color:${style.text};background:transparent;font:16px/1.5 system-ui,sans-serif;overflow-wrap:break-word}" +
            "a{color:${style.link}}pre{white-space:pre-wrap;font-family:inherit}pre a{overflow-wrap:anywhere}" +
            "blockquote{margin:8px 0;padding-left:12px;border-left:3px solid ${style.line}}" +
            ".hmelj-quote>summary{display:inline-block;list-style:none;margin:8px 0;padding:6px 16px;border-radius:12px;" +
            "background:rgba(128,128,128,.28);color:${style.text};font-size:14px;font-weight:500;line-height:28px}" +
            ".hmelj-quote:not([open])>summary>span+span,.hmelj-quote[open]>summary>span:first-child{display:none}"

    // Nach den Regeln der Mail: Feste Breiten fügen sich, was trotzdem breiter ist, verkleinert die Webansicht.
    private const val FIT_CSS =
        "img{max-width:100%!important;height:auto!important}table{max-width:100%!important}#hmelj-mail{margin:0!important;min-width:0!important}"

    private val LINKS = setOf("href", "src", "action", "formaction", "xlink:href", "background", "poster")
    private const val QUOTES = ".quoted-block, .gmail_quote, blockquote[type=cite], #divRplyFwdMsg ~ div, .moz-cite-prefix + blockquote"
    private const val MIN_OWN_TEXT = 2
}
