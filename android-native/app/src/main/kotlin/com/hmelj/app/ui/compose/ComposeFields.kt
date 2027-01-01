package com.hmelj.app.ui.compose

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.hmelj.app.R
import com.hmelj.app.data.compose.Recipient
import com.hmelj.app.data.compose.Suggestion
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.data.compose.QuoteHtml
import com.hmelj.app.data.storage.SafeFileName
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.InlineImage
import com.hmelj.app.ui.mail.MailBody
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.settings.bytes
import com.hmelj.app.ui.theme.tabular
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.jsoup.Jsoup

/** Eine Zeile im Kopf der Mail, mit ihrem Namen links. Wird sie höher, bleiben Name und Knopf oben. */
@Composable
fun FieldRow(label: String, modifier: Modifier = Modifier, end: @Composable () -> Unit = {}, content: @Composable (Modifier) -> Unit) {
    Column(modifier) {
        Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp)) {
            Box(Modifier.widthIn(min = 56.dp).heightIn(min = 54.dp).padding(end = 8.dp), contentAlignment = Alignment.CenterStart) {
                Text(label, Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Box(Modifier.weight(1f).heightIn(min = 54.dp), contentAlignment = Alignment.CenterStart) { content(Modifier.fillMaxWidth()) }
            Box(Modifier.heightIn(min = 54.dp), contentAlignment = Alignment.Center) { end() }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
    }
}

/** Empfänger als Kärtchen, dahinter das Textfeld. Die Vorschläge stehen darunter und schieben den Rest nach unten. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun RecipientRow(label: String, field: RecipientField, model: ComposeViewModel, focus: FocusRequester? = null, end: @Composable () -> Unit = {}) {
    val colors = MaterialTheme.colorScheme
    val lifecycle = LocalLifecycleOwner.current
    var focused by remember { mutableStateOf(false) }
    val suggestions by produceState(emptyList<Suggestion>(), field, field.typed, focused) {
        if (!focused || field.typed.isBlank()) {
            value = emptyList()
            return@produceState
        }
        delay(SUGGEST_AFTER_MS)
        value = model.suggestions(field)
    }
    Column {
        FieldRow(label, end = end) { modifier ->
            FlowRow(modifier.padding(vertical = 3.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                for (person in field.people) PersonChip(person, onRemove = { model.remove(field, person) }, onCorrect = { model.correct(field, person) })
                // Erst beim Tippen braucht das Feld Platz. Sonst stünde unter den Kärtchen eine leere Zeile.
                val room = if (focused || field.typed.isNotEmpty() || field.people.isEmpty()) 120.dp else 48.dp
                BasicTextField(
                    field.input,
                    Modifier.weight(1f).widthIn(min = room).heightIn(min = 48.dp).then(if (focus == null) Modifier else Modifier.focusRequester(focus))
                        .onFocusChanged {
                            // Wer weitergeht, hat diese Adresse fertig. Beim Drehen geht niemand weiter, da bleibt sie halb getippt.
                            if (focused && !it.isFocused && lifecycle.lifecycle.currentState == Lifecycle.State.RESUMED) model.finish(field)
                            focused = it.isFocused
                        }
                        .onPreviewKeyEvent { event ->
                            val last = field.people.lastOrNull()
                            if (event.key == Key.Backspace && event.type == KeyEventType.KeyDown && field.typed.isEmpty() && last != null) {
                                model.remove(field, last)
                                true
                            } else {
                                false
                            }
                        }
                        .semantics { contentDescription = "$label, Empfänger eingeben" },
                    inputTransformation = remember(field) { model.entering(field) }, textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), cursorBrush = SolidColor(colors.primary),
                    keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
                    // Erst die Adresse abschließen, beim nächsten Mal geht es ins nächste Feld.
                    onKeyboardAction = { default -> if (field.typed.isBlank()) default() else model.finish(field) },
                    decorator = { inner -> Box(contentAlignment = Alignment.CenterStart) { inner() } },
                )
            }
        }
        for (suggestion in suggestions) SuggestionRow(suggestion) { model.add(field, suggestion.recipient) }
    }
}

@Composable
private fun SuggestionRow(suggestion: Suggestion, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().background(colors.surfaceContainerHighest).clickable(role = Role.Button, onClickLabel = "Übernehmen", onClick = onClick).heightIn(min = 52.dp).padding(start = 84.dp, top = 6.dp, end = 20.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(suggestion.recipient.label, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (suggestion.detail.isNotBlank()) Text(suggestion.detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
        }
    }
}

@Composable
private fun PersonChip(person: Recipient, onRemove: () -> Unit, onCorrect: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    var open by remember { mutableStateOf(false) }
    val wrong = !person.valid
    Box(Modifier.clickable(interactionSource = null, indication = null, role = Role.DropdownList) { open = true }.padding(vertical = 6.dp)) {
        Row(
            Modifier.heightIn(min = 36.dp).widthIn(max = 260.dp).clip(MaterialTheme.shapes.small).background(if (wrong) colors.errorContainer else colors.surfaceContainerHighest).padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            if (wrong) Icon(painterResource(R.drawable.ic_alert), contentDescription = "Keine gültige Adresse", Modifier.size(16.dp), tint = colors.error)
            Text(person.label, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = if (wrong) colors.error else colors.onSurface, maxLines = 3, overflow = TextOverflow.MiddleEllipsis)
        }
        HmeljMenu(
            open, { open = false },
            listOfNotNull(
                MenuEntry(R.drawable.ic_compose, "Bearbeiten", person.address.ifEmpty { null }.takeIf { it != person.label }, onCorrect).takeIf { !person.group },
                MenuEntry(R.drawable.ic_close, "Entfernen", onClick = onRemove),
            ),
        )
    }
}

/** Seitlich rollend, je Datei mit Größe und Kreuz. */
@Composable
fun AttachmentRow(files: List<DraftAttachmentEntity>, copying: Int, onRemove: (DraftAttachmentEntity) -> Unit) {
    if (files.isEmpty() && copying == 0) return
    val colors = MaterialTheme.colorScheme
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        for (file in files) {
            val name = SafeFileName.of(file.name)
            Row(
                Modifier.widthIn(max = 270.dp).heightIn(min = 56.dp).border(1.dp, colors.outlineVariant, MaterialTheme.shapes.small).padding(start = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_attachment), contentDescription = null, Modifier.size(20.dp), tint = colors.onSurfaceVariant)
                Column(Modifier.weight(1f, fill = false).padding(vertical = 6.dp)) {
                    Text(name, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                    Text(bytes(file.size), style = MaterialTheme.typography.labelSmall.tabular(), fontWeight = FontWeight.Normal, color = colors.onSurfaceVariant)
                }
                IconAction(R.drawable.ic_close, "$name entfernen", { onRemove(file) }, tint = colors.onSurfaceVariant)
            }
        }
        if (copying > 0) Text("Wird angehängt …", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
    }
}

/** Was von den Voreinstellungen abweicht, mit einem Kreuz zum Zurücknehmen. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DeviationChips(model: ComposeViewModel) {
    val all = listOfNotNull(
        when (model.priority) {
            "high" -> "Hohe Priorität" to { model.choosePriority("normal") }
            "low" -> "Niedrige Priorität" to { model.choosePriority("normal") }
            else -> null
        },
        model.followUpDays?.let { days -> "Erinnern nach ${if (days == 1) "1 Tag" else "$days Tagen"}" to { model.chooseFollowUp(null) } },
        if (model.receipt) "Lesebestätigung" to { model.chooseReceipt(false) } else null,
    )
    if (all.isEmpty()) return
    val colors = MaterialTheme.colorScheme
    FlowRow(Modifier.padding(horizontal = 20.dp, vertical = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((label, remove) in all) {
            Box(Modifier.clickable(interactionSource = null, indication = null, role = Role.Button, onClickLabel = "Entfernen", onClick = remove).padding(vertical = 5.dp)) {
                Row(
                    Modifier.heightIn(min = 38.dp).clip(MaterialTheme.shapes.small).background(colors.primaryContainer).padding(start = 12.dp, end = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(label, style = MaterialTheme.typography.labelMedium, color = colors.onPrimaryContainer)
                    Icon(painterResource(R.drawable.ic_close), contentDescription = null, Modifier.size(16.dp), tint = colors.onPrimaryContainer)
                }
            }
        }
    }
}

/** Signatur oder Zitat: bleibt, wie es ist. Aufklappen zeigt alles, das Kreuz nimmt es weg. */
@Composable
fun FixedBlock(name: String, html: String, inlineImage: (String) -> InlineImage?, onRemove: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val line = colors.outlineVariant
    var open by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
    val beginning by produceState("", html) { value = withContext(Dispatchers.Default) { Jsoup.parseBodyFragment(html.take(LONG_START)).text().take(200) } }
    Column(Modifier.padding(horizontal = 20.dp, vertical = 6.dp).fillMaxWidth().drawBehind { drawRect(line, size = Size(3.dp.toPx(), size.height)) }.padding(start = 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier.weight(1f).clickable(role = Role.Button, onClickLabel = if (open) "Zuklappen" else "Aufklappen") { open = !open }.heightIn(min = 48.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(if (open) R.drawable.ic_chevron_up else R.drawable.ic_chevron_down), contentDescription = null, Modifier.size(20.dp), tint = colors.onSurfaceVariant)
                Column(Modifier.padding(vertical = 4.dp)) {
                    Text(name, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
                    if (!open && beginning.isNotBlank()) Text(beginning, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            IconAction(R.drawable.ic_close, "$name entfernen", onRemove, tint = colors.onSurfaceVariant)
        }
        if (open) {
            val shown by produceState<String?>(null, html) { value = withContext(Dispatchers.Default) { QuoteHtml.forDisplay(html) } }
            // Ohne Erlaubnis für Bilder: Beim Schreiben lädt nichts aus dem Netz nach.
            shown?.let { MailBody(it, ImagePermission.NONE, Modifier.padding(bottom = 8.dp), inlineImage = inlineImage) }
        }
    }
}

/** Ein Hinweis unter dem Kopf, der bleibt, bis es wieder geht. */
@Composable
fun Banner(text: String) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().background(colors.errorContainer).padding(horizontal = 20.dp, vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Icon(painterResource(R.drawable.ic_alert), contentDescription = "Warnung", Modifier.size(20.dp), tint = colors.error)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
    }
}

private const val SUGGEST_AFTER_MS = 120L
private const val LONG_START = 20_000
