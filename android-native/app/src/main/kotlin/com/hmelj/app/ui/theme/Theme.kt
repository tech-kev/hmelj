package com.hmelj.app.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hmelj.app.R

/*
 * Werte aus DESIGN.md, Abschnitte 2 bis 4. Kein Material You: Die Farben sind die der
 * Weboberfläche (public/css/app.css).
 *
 * `surface` ist der Seitengrund, die Listenfläche darauf ist `surfaceContainerLow`.
 */

private val LightScheme = lightColorScheme(
    background = Color(0xFFF4F6FA), surface = Color(0xFFF4F6FA),
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color.White, surfaceContainer = Color.White,
    surfaceContainerHigh = Color.White, surfaceBright = Color.White,
    surfaceContainerHighest = Color(0xFFEEF1F7), surfaceVariant = Color(0xFFEEF1F7), surfaceDim = Color(0xFFEEF1F7),
    onBackground = Color(0xFF171B26), onSurface = Color(0xFF171B26),
    onSurfaceVariant = Color(0xFF586074), outline = Color(0xFF586074), outlineVariant = Color(0xFFE0E5EE),
    primary = Color(0xFF3157D5), onPrimary = Color.White,
    primaryContainer = Color(0xFFE2E9FE), secondaryContainer = Color(0xFFE2E9FE),
    onPrimaryContainer = Color(0xFF21409F), onSecondaryContainer = Color(0xFF21409F), secondary = Color(0xFF21409F),
    onSecondary = Color.White,
    error = Color(0xFFB42318), onErrorContainer = Color(0xFFB42318), onError = Color.White, errorContainer = Color(0xFFFDE8E5),
    tertiary = Color(0xFF6D4A05), onTertiaryContainer = Color(0xFF6D4A05), tertiaryContainer = Color(0xFFFDF4DF), onTertiary = Color.White,
    scrim = Color(0x730F1423),
    inverseSurface = Color(0xFF2B303B), inverseOnSurface = Color(0xFFF3F5FA), inversePrimary = Color(0xFFA9BFFF),
    surfaceTint = Color.Transparent,
)

private val DarkScheme = darkColorScheme(
    background = Color(0xFF0F1217), surface = Color(0xFF0F1217),
    surfaceContainerLowest = Color(0xFF171B22), surfaceContainerLow = Color(0xFF171B22), surfaceContainer = Color(0xFF171B22),
    surfaceContainerHigh = Color(0xFF171B22), surfaceBright = Color(0xFF171B22),
    surfaceContainerHighest = Color(0xFF212732), surfaceVariant = Color(0xFF212732), surfaceDim = Color(0xFF212732),
    onBackground = Color(0xFFE7EAF0), onSurface = Color(0xFFE7EAF0),
    onSurfaceVariant = Color(0xFF9EA7B8), outline = Color(0xFF9EA7B8), outlineVariant = Color(0xFF2A313D),
    primary = Color(0xFF8FABFF), onPrimary = Color(0xFF0D1633),
    primaryContainer = Color(0xFF25315A), secondaryContainer = Color(0xFF25315A),
    onPrimaryContainer = Color(0xFFC9D6FF), onSecondaryContainer = Color(0xFFC9D6FF), secondary = Color(0xFFC9D6FF),
    onSecondary = Color(0xFF0D1633),
    error = Color(0xFFFF9A90), onErrorContainer = Color(0xFFFF9A90), onError = Color(0xFF3B0905), errorContainer = Color(0xFF43201E),
    tertiary = Color(0xFFF0CD7C), onTertiaryContainer = Color(0xFFF0CD7C), tertiaryContainer = Color(0xFF2C2617), onTertiary = Color(0xFF171B22),
    scrim = Color(0x9E000000),
    inverseSurface = Color(0xFFE7EAF0), inverseOnSurface = Color(0xFF171B26), inversePrimary = Color(0xFF21409F),
    surfaceTint = Color.Transparent,
)

/** Farben ohne Material-Rolle. */
@Immutable
data class HmeljColors(
    val ok: Color,
    val onOk: Color,
    val okContainer: Color,
    val star: Color,
    /** Hinterlegte Suchtreffer, die Schrift darauf bleibt `onSurface`. */
    val mark: Color,
)

private val LightColors =
    HmeljColors(ok = Color(0xFF176B3F), onOk = Color.White, okContainer = Color(0xFFD9F0E2), star = Color(0xFFB57700), mark = Color(0xFFE9CF97))
private val DarkColors =
    HmeljColors(ok = Color(0xFF6FD3A0), onOk = Color(0xFF0A2A1A), okContainer = Color(0xFF173A2A), star = Color(0xFFEFB52F), mark = Color(0xFF5B4A20))

private val LocalHmeljColors = staticCompositionLocalOf { LightColors }

@OptIn(ExperimentalTextApi::class)
private fun instrumentSans(weight: Int) =
    Font(R.font.instrument_sans, FontWeight(weight), variationSettings = FontVariation.Settings(FontVariation.weight(weight)))

val InstrumentSans = FontFamily(instrumentSans(400), instrumentSans(500), instrumentSans(600), instrumentSans(700))

private fun style(size: Int, line: Int, weight: Int) =
    TextStyle(fontFamily = InstrumentSans, fontSize = size.sp, lineHeight = line.sp, fontWeight = FontWeight(weight), letterSpacing = 0.sp)

private fun TextStyle.own() = copy(fontFamily = InstrumentSans, letterSpacing = 0.sp)

/** Gleich breite Ziffern, für Uhrzeiten und Zähler. */
fun TextStyle.tabular() = copy(fontFeatureSettings = "tnum")

/** Schrift in einem Zeichen fester Größe: Sie wächst höchstens bis zum [most]-fachen mit. */
@Composable
fun TextStyle.limited(most: Float): TextStyle {
    val scale = LocalDensity.current.fontScale
    return if (scale <= most) this else copy(fontSize = fontSize * (most / scale), lineHeight = lineHeight * (most / scale))
}

private val HmeljTypography = Typography().run {
    Typography(
        // Vom Entwurf nicht benutzt, aber auch dort nie die Schrift von Android.
        displayLarge = displayLarge.own(), displayMedium = displayMedium.own(), displaySmall = displaySmall.own(),
        headlineLarge = headlineLarge.own(), titleSmall = titleSmall.own(),
        headlineMedium = style(28, 32, 700),
        headlineSmall = style(23, 28, 700),
        titleLarge = style(20, 26, 700),
        titleMedium = style(16, 20, 700),
        bodyLarge = style(16, 24, 400),
        bodyMedium = style(15, 20, 400),
        bodySmall = style(14, 19, 400),
        labelLarge = style(16, 20, 600),
        labelMedium = style(14, 18, 600),
        labelSmall = style(13, 17, 500),
    )
}

private val HmeljShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(24.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

object HmeljTheme {
    val colors: HmeljColors
        @Composable get() = LocalHmeljColors.current

    /** Die Zahl im Zähler, als Einziges kleiner als 13 sp. */
    val badge = style(12, 14, 700).tabular()
}

@Composable
fun HmeljTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalHmeljColors provides if (dark) DarkColors else LightColors) {
        MaterialTheme(if (dark) DarkScheme else LightScheme, shapes = HmeljShapes, typography = HmeljTypography, content = content)
    }
}
