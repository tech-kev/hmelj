package com.hmelj.app.ui.sort

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Snackbar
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
        Snackbar(
            Modifier.padding(horizontal = 16.dp, vertical = 12.dp).heightIn(min = 52.dp).semantics { liveRegion = LiveRegionMode.Polite },
            shape = MaterialTheme.shapes.medium,
            action = message.button?.let { label -> { TextButton(onClick = { messages.press(message) }) { Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.inversePrimary) } } },
        ) { Text(message.text, style = MaterialTheme.typography.bodyMedium) }
    }
}
