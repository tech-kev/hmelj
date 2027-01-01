package com.hmelj.app.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.ui.list.serverSettings
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Was beim Schreiben gilt. Alles davon verwaltet der Server, damit es überall gleich ist. */
@Composable
fun WritingScreen(app: HmeljApplication, onBack: () -> Unit) {
    val settings by remember { serverSettings(app) }.collectAsStateWithLifecycle(null)
    fun change(name: String, value: JsonElement) {
        if (app.link.offlineSince.value != null) return app.messages.say(NEEDS_CONNECTION)
        app.scope.launch { if (!app.sync.changeSettings(JsonObject(mapOf(name to value)))) app.messages.say("Das hat der Server nicht übernommen") }
    }
    SettingsPage(app, "Schreiben", onBack) {
        Text("Gilt auch am Desktop", Modifier.padding(horizontal = 20.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val known = settings ?: return@SettingsPage
        SettingsHeading("Senden zurücknehmen")
        // Am Desktop sind auch andere Zeiten möglich, die gewählte steht immer mit da.
        Choices((listOf(0, 10, 20, 30) + known.undoSendSeconds).distinct().sorted().map { it to if (it == 0) "Aus" else "$it Sekunden" }, known.undoSendSeconds, { change("undoSendSeconds", JsonPrimitive(it)) })
        SettingsHeading("Vor dem Senden nachfragen")
        Toggle("Betreff fehlt", known.subjectReminder) { change("subjectReminder", JsonPrimitive(it)) }
        Toggle("Anhang erwähnt, aber keiner dabei", known.attachmentReminder) { change("attachmentReminder", JsonPrimitive(it)) }
        Toggle("Antwort geht nur an einen von mehreren", known.replyAllNudge) { change("replyAllNudge", JsonPrimitive(it)) }
        SettingsHeading("Zitat beim Antworten")
        Choices(listOf("below" to "Unter dem Text", "above" to "Über dem Text", "none" to "Ohne"), known.replyQuotePosition.takeIf { it == "above" || it == "none" } ?: "below", { change("replyQuotePosition", JsonPrimitive(it)) })
        SettingsHeading("Lesebestätigung")
        Toggle("Immer um eine Lesebestätigung bitten", known.requestReadReceipt) { change("requestReadReceipt", JsonPrimitive(it)) }
    }
}

@Composable
private fun Toggle(label: String, on: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().toggleable(on, role = Role.Switch, onValueChange = onChange).heightIn(min = 56.dp).padding(horizontal = 20.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface)
        Switch(on, onCheckedChange = null)
    }
}
