package com.hmelj.app.ui.sort

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

/** Die Leiste über der Kontoleiste oder Aktionsleiste. Jede Seite zeigt dieselbe. */
@Composable
fun MessageBar(messages: Messages, modifier: Modifier = Modifier) {
    val current by messages.current.collectAsStateWithLifecycle()
    // Beim Verschwinden steht der letzte Text noch da, solange er verblasst.
    var last by remember { mutableStateOf<Message?>(null) }
    current?.let { last = it }
    AnimatedVisibility(current != null, modifier, enter = fadeIn(), exit = fadeOut()) {
        val message = last ?: return@AnimatedVisibility
        val colors = MaterialTheme.colorScheme
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 12.dp).fillMaxWidth().shadow(6.dp, MaterialTheme.shapes.medium).background(colors.inverseSurface, MaterialTheme.shapes.medium)
                // Was darunter liegt, bekommt den Fingertipp nicht.
                .pointerInput(Unit) {}.heightIn(min = 52.dp).padding(start = 16.dp, end = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(message.text, Modifier.weight(1f).padding(top = 8.dp, bottom = 8.dp, end = 8.dp), style = MaterialTheme.typography.bodyMedium, color = colors.inverseOnSurface)
            message.button?.let { label ->
                TextButton(onClick = { messages.press(message) }) { Text(label, style = MaterialTheme.typography.labelLarge, color = colors.inversePrimary) }
            }
        }
    }
}
