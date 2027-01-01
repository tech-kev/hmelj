package com.hmelj.app.data.compose

import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

/** Was eine andere App oder ein Link in eine neue Mail eintragen will. Es ist fremder Inhalt: Gesendet wird er nie von selbst. */
data class Prefill(val to: String = "", val cc: String = "", val bcc: String = "", val subject: String = "", val text: String = "")

/** `mailto:`-Adressen nach RFC 6068. Anhänge darf ein Link nicht verlangen. */
object Mailto {
    fun parse(link: String): Prefill? {
        if (!link.startsWith("mailto:", ignoreCase = true)) return null
        val rest = link.substring("mailto:".length).substringBefore('#')
        val fields = rest.substringAfter('?', "").split('&').filter { '=' in it }.groupBy({ decode(it.substringBefore('=')).lowercase() }, { decode(it.substringAfter('=')) })
        fun people(name: String) = fields[name].orEmpty()
        fun line(text: String) = text.replace(Regex("[\\r\\n\\t]+"), " ").trim().take(LONGEST_LINE)
        return Prefill(
            to = addresses(rest.substringBefore('?').split(',').map(::decode) + people("to")),
            cc = addresses(people("cc")),
            bcc = addresses(people("bcc")),
            subject = line(fields["subject"]?.firstOrNull().orEmpty()),
            text = fields["body"]?.joinToString("\n").orEmpty().replace("\r\n", "\n").take(LONGEST_TEXT),
        )
    }

    private fun addresses(all: List<String>) = Recipients.format(all.flatMap(Recipients::parse).filter { !it.group }.take(MOST))

    /** Ein `+` ist hier ein Plus und kein Leerzeichen. */
    private fun decode(text: String): String {
        if ('%' !in text) return text
        val bytes = ByteBuffer.allocate(text.length * 4)
        var i = 0
        while (i < text.length) {
            val code = if (text[i] == '%' && i + 2 < text.length) text.substring(i + 1, i + 3).toIntOrNull(16) else null
            if (code != null) {
                bytes.put(code.toByte())
                i += 3
            } else {
                val point = text.codePointAt(i)
                bytes.put(String(Character.toChars(point)).encodeToByteArray())
                i += Character.charCount(point)
            }
        }
        bytes.flip()
        return Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPLACE).onUnmappableCharacter(CodingErrorAction.REPLACE).decode(bytes).toString()
    }

    private const val LONGEST_LINE = 2_000
    private const val LONGEST_TEXT = 200_000
    private const val MOST = 100
}
