package com.hmelj.app.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.sync.MailSync
import com.hmelj.app.ui.BrowserPage
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import com.hmelj.app.ui.openServer
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal const val EVERYWHERE = "Gilt auch am Desktop"

@Composable
internal fun SettingsNote(text: String) =
    Text(text, Modifier.padding(horizontal = 20.dp, vertical = 4.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

/** Die ganze Zeile schaltet. */
@Composable
internal fun SwitchLine(title: String, detail: String?, on: Boolean, onChange: (Boolean) -> Unit, enabled: Boolean = true, leading: (@Composable () -> Unit)? = null) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().toggleable(on, enabled = enabled, role = Role.Switch, onValueChange = onChange).heightIn(min = 60.dp).padding(horizontal = 20.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = if (enabled) colors.onSurface else colors.onSurfaceVariant)
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        Switch(on, onCheckedChange = null, enabled = enabled)
    }
}

/**
 * Umschaltbare Leiste. Bei großer Schrift, oder wenn am Server ein Wert steht, den sie sonst nicht
 * anbietet, werden Auswahlpunkte daraus: Nebeneinander bräche jedes Wort mehrfach um.
 */
@Composable
internal fun <T> Segments(options: List<Pair<T, String>>, chosen: T, onChoose: (T) -> Unit) {
    if (LocalDensity.current.fontScale >= 1.3f || options.size > 4) return Choices(options, chosen, onChoose)
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.padding(horizontal = 20.dp, vertical = 8.dp).fillMaxWidth().height(IntrinsicSize.Min).clip(MaterialTheme.shapes.medium).background(colors.surfaceContainerHighest).padding(4.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        for ((value, label) in options) {
            val on = value == chosen
            Box(
                Modifier.weight(1f).fillMaxHeight().heightIn(min = 48.dp).clip(MaterialTheme.shapes.small).background(if (on) colors.primary else colors.surfaceContainerHighest)
                    .selectable(on, role = Role.RadioButton) { onChoose(value) }.padding(horizontal = 4.dp, vertical = 6.dp),
                contentAlignment = Alignment.Center,
            ) { Text(label, style = MaterialTheme.typography.labelLarge, color = if (on) colors.onPrimary else colors.onSurface, textAlign = TextAlign.Center) }
        }
    }
}

/** Zeile mit dem Wert rechts. Antippen öffnet die Auswahl, und jede Wahl gilt sofort. */
@Composable
internal fun <T> ChoiceLine(title: String, detail: String?, options: List<Pair<T, String>>, chosen: T, onChoose: (T) -> Unit, explains: String? = null, longNames: Map<T, String> = emptyMap()) {
    val colors = MaterialTheme.colorScheme
    var open by rememberSaveable(title) { mutableStateOf(false) }
    val value = options.firstOrNull { it.first == chosen }?.second.orEmpty()
    val stacked = LocalDensity.current.fontScale >= 1.3f
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button) { open = true }.heightIn(min = 60.dp).padding(horizontal = 20.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            if (stacked) Text(value, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        if (!stacked) Text(value, Modifier.widthIn(max = 160.dp), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant, textAlign = TextAlign.End)
    }
    if (open) AlertDialog(
        onDismissRequest = { open = false },
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (explains != null) Text(explains, Modifier.padding(bottom = 8.dp), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                Column(Modifier.selectableGroup()) {
                    for ((option, label) in options) Row(
                        Modifier.fillMaxWidth().selectable(option == chosen, role = Role.RadioButton) { onChoose(option) }.heightIn(min = 48.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(option == chosen, onClick = null)
                        Text(longNames[option] ?: label, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { open = false }) { Text("Fertig", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) } },
        containerColor = colors.surfaceContainerLow,
    )
}

data class BrowserEntry(val icon: Int, val title: String, val page: BrowserPage)

/** Was die App nicht selbst kann, gesammelt auf eigener Fläche. */
@Composable
internal fun BrowserBlock(app: HmeljApplication, entries: List<BrowserEntry>) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    Column(Modifier.padding(start = 12.dp, end = 12.dp, top = 20.dp).fillMaxWidth().clip(MaterialTheme.shapes.large).background(colors.surfaceContainerHighest).padding(vertical = 8.dp)) {
        Text("Öffnet im Browser", Modifier.padding(horizontal = 20.dp, vertical = 4.dp).semantics { heading() }, style = MaterialTheme.typography.titleSmall, color = colors.onSurface)
        Text("Der Browser hat eine eigene Anmeldung.", Modifier.padding(start = 20.dp, end = 20.dp, bottom = 4.dp), style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        for (entry in entries) SettingsLine(entry.icon, entry.title, null, leaves = true) { openServer(context, app, entry.page) }
    }
}

/**
 * Die Einstellungen, die der Server für alle Geräte führt. Eine Änderung steht sofort da, auch wenn
 * der Server erst Sekunden später antwortet. Nimmt er sie nicht an, springt sie mit einer Meldung zurück.
 */
internal class ServerChoices(private val app: HmeljApplication) {
    private val pending = mutableStateMapOf<String, JsonElement>()

    fun shown(stored: JsonObject): ServerSettings = ServerJson.decodeFromJsonElement(ServerSettings.serializer(), JsonObject(stored + pending))

    fun change(name: String, value: Boolean) = change(mapOf(name to JsonPrimitive(value)))
    fun change(name: String, value: String) = change(mapOf(name to JsonPrimitive(value)))
    fun change(name: String, value: Int) = change(mapOf(name to JsonPrimitive(value)))

    fun change(values: Map<String, JsonElement>) {
        if (app.link.offlineSince.value != null) return app.messages.say(NEEDS_CONNECTION)
        pending += values
        // Nicht an die Seite gebunden, und der Reihe nach: Der zuletzt gewählte Wert soll auch zuletzt ankommen.
        app.scope.launch {
            val taken = order.withLock { app.sync.changeSettings(JsonObject(values)) }
            if (taken) delay(SETTLED_MS) else app.messages.say("Das hat der Server nicht übernommen")
            for ((name, value) in values) if (pending[name] == value) pending -= name
        }
    }

    private companion object {
        val order = Mutex()

        /** Bis die Datenbank den neuen Stand gemeldet hat. Sonst spränge der Schalter kurz zurück. */
        const val SETTLED_MS = 500L
    }
}

/** Null, solange der Server sie noch nie genannt hat. */
@Composable
internal fun rememberServerSettings(app: HmeljApplication, choices: ServerChoices): ServerSettings? {
    val json by remember { app.database.accounts().observeDocument(MailSync.SETTINGS) }.collectAsState(null)
    val stored = remember(json) { json?.let { ServerJson.parseToJsonElement(it) as? JsonObject } } ?: return null
    return choices.shown(stored)
}
