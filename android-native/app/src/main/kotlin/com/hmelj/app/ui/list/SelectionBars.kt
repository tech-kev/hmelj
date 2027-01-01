package com.hmelj.app.ui.list

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hmelj.app.R
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.settings.number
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
            .padding(horizontal = 6.dp).heightIn(min = 64.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconAction(R.drawable.ic_close, "Auswahl beenden", onEnd, tint = colors.onPrimaryContainer)
        Text(
            if (selection.rows.isEmpty()) "Mails auswählen" else "${number(selection.rows.size)} ausgewählt", Modifier.weight(1f).padding(start = 6.dp).semantics { heading(); liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.titleLarge.tabular(), color = colors.onPrimaryContainer, maxLines = 2, overflow = TextOverflow.Ellipsis,
        )
        val all = selection.all
        if (all != null && all.size > selection.rows.size) {
            TextButton(onClick = onAll) { Text("Alle ${number(all.size)}", style = MaterialTheme.typography.labelLarge.tabular(), color = colors.onPrimaryContainer) }
        }
        Box {
            IconAction(R.drawable.ic_more, "Mehr", { open = true }, iconModifier = Modifier.rotate(90f), tint = colors.onPrimaryContainer)
            HmeljMenu(open, { open = false }, menu)
        }
    }
}

/** Steht während der Auswahl an der Stelle der Kontoleiste. */
@Composable
fun SelectionBar(actions: List<BarAction>, enabled: Boolean, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(modifier.background(colors.background)) {
        HorizontalDivider(color = colors.outlineVariant)
        Row(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).padding(horizontal = 4.dp).heightIn(min = 75.dp), verticalAlignment = Alignment.CenterVertically) {
            for (action in actions) BarButton(action, enabled)
        }
    }
}

@Composable
private fun RowScope.BarButton(action: BarAction, enabled: Boolean) {
    val colors = MaterialTheme.colorScheme
    val ink = if (enabled) colors.onSurface else colors.onSurfaceVariant
    Column(
        Modifier.weight(1f).clickable(enabled, role = Role.Button, onClick = action.onClick).heightIn(min = 64.dp).padding(vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
    ) {
        Icon(painterResource(action.icon), contentDescription = null, Modifier.size(24.dp), tint = ink)
        // Wie in der Kontoleiste wächst die Beschriftung nur bis 16 sp mit.
        Text(
            action.label, style = MaterialTheme.typography.labelSmall, fontSize = minOf(13f, 16f / LocalDensity.current.fontScale).sp, color = ink,
            maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center,
        )
    }
}
