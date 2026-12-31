package com.hmelj.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hmelj.app.R

// Ein Quadrat ist ein Konto, ein Kreis ist eine Person.

private val PersonColors = listOf(
    0xFF3B6BB0, 0xFF84630F, 0xFF5B5FC7, 0xFFA8436F, 0xFF27737F, 0xFFA94F2A, 0xFF8450A8, 0xFF566179,
).map { Color(it) }

private val WORD_BREAK = Regex("[\\s,._-]+")
private val NOT_WORD = Regex("[^\\p{L}\\p{N}]")

/** Wie `avatarColor` im Web (public/js/app.js): dieselbe Person hat überall dieselbe Farbe. */
fun personColorIndex(name: String, address: String): Int {
    // hashCode() rechnet genauso: mal 31, 32 Bit, je UTF-16-Zeichen.
    val hash = address.ifEmpty { name }.lowercase().hashCode()
    return Integer.remainderUnsigned(hash, PersonColors.size)
}

/** Wie `avatarInitials` im Web. */
fun initialsOf(name: String, address: String): String {
    val source = name.trim().ifEmpty { address.substringBefore('@') }
    val words = source.split(WORD_BREAK).map { it.replace(NOT_WORD, "") }.filter { it.isNotEmpty() }
    if (words.isEmpty()) return "?"
    return words.take(2).joinToString("") { String(Character.toChars(it.codePointAt(0))) }.uppercase()
}

/** Kontofarben des Servers abdunkeln, bis weiße Schrift darauf 4,5:1 erreicht. */
fun readableAccountColor(color: Color): Color {
    var factor = 1f
    var result = color
    while (1.05f / (result.luminance() + 0.05f) < 4.5f) {
        // Immer von der Ausgangsfarbe aus: Gerundete Zwischenschritte ergäben eine andere Farbe.
        factor *= 0.96f
        result = Color((color.red * 255 * factor).toInt(), (color.green * 255 * factor).toInt(), (color.blue * 255 * factor).toInt())
    }
    return result
}

@Composable
fun PersonAvatar(name: String, address: String, modifier: Modifier = Modifier) {
    val color = remember(name, address) { PersonColors[personColorIndex(name, address)] }
    val initials = remember(name, address) { initialsOf(name, address) }
    Box(modifier.size(44.dp).background(color, CircleShape), contentAlignment = Alignment.Center) { FixedText(initials, 15.sp) }
}

@Composable
fun AccountMark(name: String, color: Int, modifier: Modifier = Modifier) {
    val fill = remember(color) { readableAccountColor(Color(color)) }
    Box(modifier.size(32.dp).background(fill, RoundedCornerShape(10.dp)), contentAlignment = Alignment.Center) {
        FixedText(name.take(1).uppercase(), 16.sp)
    }
}

@Composable
fun AllAccountsMark(modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Box(modifier.size(32.dp).background(colors.surfaceContainerHighest, RoundedCornerShape(10.dp)), contentAlignment = Alignment.Center) {
        Icon(painterResource(R.drawable.ic_all_inboxes), contentDescription = null, Modifier.size(20.dp), tint = colors.onSurface)
    }
}

/** Buchstaben in einem Zeichen fester Größe: Sie wachsen nicht mit und werden nicht vorgelesen,
 *  der volle Name steht daneben. */
@Composable
private fun FixedText(text: String, size: TextUnit) {
    val fixed = size / LocalDensity.current.fontScale
    Text(
        text, Modifier.clearAndSetSemantics {}, color = Color.White, maxLines = 1,
        style = MaterialTheme.typography.labelLarge.copy(fontSize = fixed, lineHeight = fixed, fontWeight = FontWeight.SemiBold),
    )
}
