package com.hmelj.app.ui.list

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hmelj.app.R
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.settings.number
import com.hmelj.app.ui.theme.limited
import com.hmelj.app.ui.theme.tabular

/** Ein Knopf der Leiste unten: Symbol, Beschriftung, was er tut. */
class BarAction(val icon: Int, val label: String, val onClick: () -> Unit)

/** Der Kopf während der Mehrfachauswahl, blau bis unter die Statusleiste. */
@Composable
fun SelectionHeader(selection: Selection, menu: List<MenuEntry>, onAll: () -> Unit, onEnd: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    var open by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().background(colors.primaryContainer).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top))
            .padding(horizontal = 6.dp).heightIn(min = 61.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconAction(R.drawable.ic_close, "Auswahl beenden", onEnd, tint = colors.onPrimaryContainer)
        Text(
            if (selection.rows.isEmpty()) "Mails auswählen" else "${number(selection.rows.size)} ausgewählt", Modifier.weight(1f).padding(start = 6.dp).semantics { heading(); liveRegion = LiveRegionMode.Polite },
            // Größer passte „ausgewählt“ neben den Knöpfen nicht mehr in eine Zeile.
            style = MaterialTheme.typography.titleLarge.limited(HEADER_MOST).tabular(), color = colors.onPrimaryContainer, maxLines = 2, overflow = TextOverflow.Ellipsis,
        )
        val all = selection.all
        if (all != null && all.size > selection.rows.size) {
            TextButton(onClick = onAll) { Text("Alle ${number(all.size)}", style = MaterialTheme.typography.labelLarge.limited(HEADER_MOST).tabular(), color = colors.onPrimaryContainer) }
        }
        Box {
            IconAction(R.drawable.ic_more, "Mehr", { open = true }, iconModifier = Modifier.rotate(90f), tint = colors.onPrimaryContainer)
            HmeljMenu(open, { open = false }, menu)
        }
    }
}

/**
 * Steht während der Auswahl an der Stelle der Kontoleiste. Jeder Knopf ist so breit wie seine
 * Beschriftung, der Rest verteilt sich dazwischen.
 */
@Composable
fun SelectionBar(actions: List<BarAction>, enabled: Boolean, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(modifier.background(colors.background)) {
        HorizontalDivider(color = colors.outlineVariant)
        BoxWithConstraints(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).padding(horizontal = 4.dp)) {
            val scale = LocalDensity.current.fontScale
            val style = MaterialTheme.typography.labelSmall
            val measurer = rememberTextMeasurer()
            val density = LocalDensity.current
            val room = maxWidth
            // Wie in der Kontoleiste wachsen die Beschriftungen nur bis 16 sp mit, und weniger, wenn sonst nicht alle hineinpassen.
            val size = remember(actions.map { it.label }, room, density, style) {
                generateSequence(minOf(LABEL_MOST, LABEL * scale)) { it - .5f }.takeWhile { it >= LABEL }.firstOrNull { shown ->
                    val widths = actions.map { with(density) { measurer.measure(it.label, style.copy(fontSize = (shown / scale).sp), maxLines = 1).size.width.toDp() } }
                    widths.fold(0.dp) { sum, width -> sum + maxOf(width + BUTTON_PADDING * 2, BUTTON_MIN) } <= room
                }
            }
            Row(Modifier.fillMaxWidth().heightIn(min = 75.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                // Auf einem noch schmaleren Bildschirm teilen sie ihn sich.
                for (action in actions) BarButton(action, enabled, ((size ?: LABEL) / scale).sp, if (size == null) Modifier.weight(1f) else Modifier.widthIn(min = BUTTON_MIN))
            }
        }
    }
}

@Composable
private fun BarButton(action: BarAction, enabled: Boolean, size: TextUnit, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    val ink = if (enabled) colors.onSurface else colors.onSurfaceVariant
    Column(
        modifier.clickable(enabled, role = Role.Button, onClick = action.onClick).heightIn(min = 64.dp).padding(horizontal = BUTTON_PADDING, vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
    ) {
        Icon(painterResource(action.icon), contentDescription = null, Modifier.size(24.dp), tint = ink)
        Text(action.label, style = MaterialTheme.typography.labelSmall, fontSize = size, color = ink, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
    }
}

/** Sichtbare Größe der Beschriftungen, mindestens und höchstens. */
private const val LABEL = 13f
private const val LABEL_MOST = 16f
/** So weit wächst der Kopf mit der Schriftgröße mit. */
private const val HEADER_MOST = 1.3f
private val BUTTON_MIN = 56.dp
private val BUTTON_PADDING = 4.dp
