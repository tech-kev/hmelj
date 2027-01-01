package com.hmelj.app.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.db.OutboxCount
import com.hmelj.app.data.session.SwipeAction
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(app: HmeljApplication, onBack: () -> Unit, onOffline: () -> Unit, onNotifications: () -> Unit, onSwipes: () -> Unit, onReading: () -> Unit, onWriting: () -> Unit, onAppearance: () -> Unit, onLock: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val session by app.sessions.session.collectAsStateWithLifecycle()
    val open by app.database.outbox().observeWaiting().collectAsStateWithLifecycle(OutboxCount(0, null))
    val waiting = open.count
    var asking by rememberSaveable { mutableStateOf(false) }
    var leaving by rememberSaveable { mutableStateOf(false) }
    val left by app.prefs.swipeLeft.collectAsStateWithLifecycle()
    val right by app.prefs.swipeRight.collectAsStateWithLifecycle()
    val theme by app.prefs.theme.collectAsStateWithLifecycle()
    val locks by app.lock.enabled.collectAsStateWithLifecycle()
    val stored by remember { app.offline.observe() }.collectAsStateWithLifecycle(null)
    SettingsPage(app, "Einstellungen", onBack) {
        SettingsHeading("In der App")
        SettingsLine(R.drawable.ic_theme, "Darstellung", theme.label, onClick = onAppearance)
        SettingsLine(R.drawable.ic_swipe, "Wischgesten", "Nach links: ${swipeName(left)}, nach rechts: ${swipeName(right)}", onClick = onSwipes)
        SettingsLine(R.drawable.ic_reading, "Lesen", "Textgröße, Bilder, als gelesen markieren", onClick = onReading)
        SettingsLine(R.drawable.ic_compose, "Schreiben", "Senden zurücknehmen, Nachfragen, Zitat", onClick = onWriting)
        SettingsLine(R.drawable.ic_bell, "Benachrichtigungen", pushSummary(pushState(app)), onClick = onNotifications)
        SettingsLine(R.drawable.ic_storage, "Offline und Speicher", stored?.let { if (it.total == 0) null else "${it.stored * 100L / it.total} % der Mails auf dem Handy" }, onClick = onOffline)
        SettingsLine(R.drawable.ic_lock, "App-Sperre", if (locks && app.lock.deviceIsSecure()) "An" else "Aus", onClick = onLock)
        BrowserBlock(app, BROWSER_PAGES)
        Spacer(Modifier.height(20.dp))
        SettingsLine(
            R.drawable.ic_logout, "Abmelden und alles vom Handy löschen", session?.let { listOf(it.username, it.server.substringAfter("://").trimEnd('/')).filter(String::isNotEmpty).joinToString(" bei ") },
            tint = colors.error, onClick = { asking = true },
        )
    }
    if (asking) {
        val unsent by produceState(0) { value = app.database.drafts().onlyHere() }
        AlertDialog(
            onDismissRequest = { if (!leaving) asking = false },
            title = { Text("Abmelden?", style = MaterialTheme.typography.titleLarge) },
            text = {
                Text(
                    when (waiting) {
                        0 -> ""
                        1 -> "1 Aktion im Postausgang ist noch nicht am Server und geht verloren. "
                        else -> "$waiting Aktionen im Postausgang sind noch nicht am Server und gehen verloren. "
                    } + when (unsent) {
                        0 -> ""
                        1 -> "1 geschriebene Mail liegt nur auf dem Handy und geht verloren. "
                        else -> "$unsent geschriebene Mails liegen nur auf dem Handy und gehen verloren. "
                    } + "Alle Mails und Anhänge verschwinden vom Handy. Am Server bleibt alles, wie es ist.",
                    style = MaterialTheme.typography.bodyLarge,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        leaving = true
                        // Nicht an die Seite gebunden: Einmal begonnen, läuft es zu Ende.
                        app.scope.launch { app.signOut() }
                    },
                    enabled = !leaving,
                ) { Text(if (leaving) "Wird gelöscht" else "Abmelden und löschen", style = MaterialTheme.typography.labelLarge, color = colors.error) }
            },
            dismissButton = { TextButton(onClick = { asking = false }, enabled = !leaving) { Text("Abbrechen", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) } },
            containerColor = colors.surfaceContainerLow,
        )
    }
}

@Composable
fun SettingsLine(
    icon: Int, title: String, detail: String?, tint: Color = MaterialTheme.colorScheme.onSurface,
    /** Führt aus der App hinaus, in den Browser oder zu Android. */
    leaves: Boolean = false, onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 60.dp).padding(horizontal = 20.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), contentDescription = null, Modifier.size(22.dp), tint = if (tint == colors.onSurface) colors.onSurfaceVariant else tint)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = tint)
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        if (leaves) Icon(painterResource(R.drawable.ic_external), contentDescription = "verlässt die App", Modifier.size(18.dp), tint = colors.onSurfaceVariant)
    }
}

private fun swipeName(action: SwipeAction) = when (action) {
    SwipeAction.ARCHIVE -> "archivieren"
    SwipeAction.DELETE -> "löschen"
    SwipeAction.READ -> "gelesen"
    SwipeAction.SNOOZE -> "zurückstellen"
    SwipeAction.NONE -> "nichts"
}
