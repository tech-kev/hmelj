package com.hmelj.app.data.storage

/**
 * Ein Dateiname, der gefahrlos an andere Apps gehen kann. Namen aus Mails sind nicht
 * vertrauenswürdig: Sie könnten aus dem Ordner herausführen oder mit umgekehrter
 * Schreibrichtung eine andere Endung vortäuschen.
 */
object SafeFileName {
    fun of(name: String): String {
        val clean = name.replace(INVISIBLE, "").replace(FORBIDDEN, "_").replace(SPACES, " ").trim(' ', '.')
        if (clean.isEmpty()) return FALLBACK
        val end = clean.substringAfterLast('.', "").takeIf { it.isNotEmpty() && it.length <= LONGEST_ENDING && it.length < clean.length - 1 }?.let { ".$it" }.orEmpty()
        val start = clean.removeSuffix(end)
        // Dateisysteme zählen Bytes, nicht Zeichen. Ein Zeichen aus zwei Hälften wird nicht zerteilt.
        var length = 0
        val short = buildString {
            for (point in start.codePoints().toArray()) {
                val char = String(Character.toChars(point))
                length += char.encodeToByteArray().size
                if (length > LONGEST) break
                append(char)
            }
        }
        return short.trimEnd(' ', '.').ifEmpty { FALLBACK } + end
    }

    private const val FALLBACK = "Anhang"
    private const val LONGEST = 120
    private const val LONGEST_ENDING = 10

    // Steuerzeichen, Zeichen für die Schreibrichtung und solche ohne Breite.
    private val INVISIBLE = Regex("[\\p{Cc}\\p{Cf}\\p{Co}\\p{Cs}]+")
    private val FORBIDDEN = Regex("[/\\\\:*?\"<>|]+")
    private val SPACES = Regex("\\s+")
}
