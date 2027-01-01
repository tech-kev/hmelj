package com.hmelj.app.ui.sort

import android.text.format.DateFormat
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDefaults
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.ui.folders.FolderHit
import com.hmelj.app.ui.folders.FolderHitLine
import com.hmelj.app.ui.folders.FolderSearchField
import com.hmelj.app.ui.folders.findFolders
import com.hmelj.app.ui.folders.wayTo
import com.hmelj.app.ui.theme.tabular
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime
import kotlinx.coroutines.launch

/** Rückfragen und Blätter zum Sortieren. Liegen über jeder Seite, damit sie überall gleich sind. */
@Composable
fun SortOverlay(app: HmeljApplication) {
    val sorter = app.sorter
    val question by sorter.question.collectAsStateWithLifecycle()
    val sheet by sorter.sheet.collectAsStateWithLifecycle()
    question?.let { AskFirst(it, onYes = { sorter.confirm(it) }, onNo = sorter::decline) }
    when (val open = sheet) {
        is SortSheet.Snooze -> TimeSheet(
            "Zurückstellen", if (open.rows.size > 1) "Die Mails verschwinden und kommen zur gewählten Zeit zurück." else "Die Mail verschwindet und kommt zur gewählten Zeit zurück.", sorter::closeSheet,
        ) { sorter.perform(Wish(Doing.SNOOZE, open.rows, open.view, wakeAt = it)) }
        is SortSheet.Resnooze -> TimeSheet(
            open.subject.ifBlank { "Kein Betreff" }, "Kommt bisher ${longMoment(open.wakeAt)} zurück.", sorter::closeSheet, current = open.wakeAt, onNow = { sorter.wake(open) },
        ) { sorter.resnooze(open, it) }
        is SortSheet.Move -> MoveSheet(app, open, sorter::closeSheet)
        is SortSheet.Mute -> MuteSheet(open.folder, sorter::closeSheet) { sorter.mute(open.folder, it) }
        null -> Unit
    }
}

@Composable
private fun AskFirst(question: Question, onYes: () -> Unit, onNo: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    AlertDialog(
        onDismissRequest = onNo,
        // Sonst wird er bei kurzem Text so schmal, dass die Knöpfe untereinander rutschen.
        modifier = Modifier.widthIn(min = 336.dp),
        title = { Text(question.title, style = MaterialTheme.typography.titleLarge) },
        text = question.text?.let { { Text(it, style = MaterialTheme.typography.bodyLarge) } },
        confirmButton = {
            // Was nicht zurückkommt, sieht anders aus als der Weg in den Papierkorb.
            if (question.forGood.isNotEmpty()) {
                Button(
                    onYes, Modifier.heightIn(min = 48.dp), shape = MaterialTheme.shapes.medium,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.error, contentColor = colors.onError), contentPadding = PaddingValues(horizontal = 16.dp),
                ) { Text(question.button, style = MaterialTheme.typography.labelLarge) }
            } else {
                TextButton(onClick = onYes) { Text(question.button, style = MaterialTheme.typography.labelLarge, color = if (question.dangerous) colors.error else colors.onPrimaryContainer) }
            }
        },
        dismissButton = { TextButton(onClick = onNo) { Text("Abbrechen", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) } },
        containerColor = colors.surfaceContainerLow,
    )
}

/** Ein Blatt von unten, in den Farben der App. [content] bekommt den Weg, es mit Bewegung zu schließen. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Sheet(onClose: () -> Unit, content: @Composable (leave: (then: () -> Unit) -> Unit) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val state: SheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    ModalBottomSheet(onDismissRequest = onClose, sheetState = state, containerColor = colors.surfaceContainerLow, contentColor = colors.onSurface, tonalElevation = 0.dp, scrimColor = colors.scrim) {
        content { then ->
            // Erst wirken, dann schließen: Was gewählt ist, hängt nicht an der Bewegung.
            then()
            scope.launch { state.hide() }.invokeOnCompletion { onClose() }
        }
    }
}

@Composable
internal fun SheetTitle(title: String, text: String?) {
    Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.onSurface, maxLines = 3, overflow = TextOverflow.Ellipsis)
        if (text != null) Text(text, style = MaterialTheme.typography.bodyMedium.tabular(), color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
internal fun TimeLine(icon: Int, label: String, moment: String?, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 56.dp).padding(horizontal = 20.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
        if (moment != null) Text(moment, style = MaterialTheme.typography.bodyMedium.tabular(), color = colors.onSurfaceVariant)
    }
}

@Composable
private fun TimeSheet(title: String, text: String, onClose: () -> Unit, current: Long? = null, onNow: (() -> Unit)? = null, onTime: (Long) -> Unit) {
    var picking by rememberSaveable { mutableStateOf(false) }
    Sheet(onClose) { leave ->
        Column(Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle(title, text)
            if (onNow != null) TimeLine(R.drawable.ic_inbox, "Jetzt zurückholen", null) { leave(onNow) }
            val choices = remember { SnoozeTimes.choices(ZonedDateTime.now()) }
            for ((choice, at) in choices) {
                val millis = at.toInstant().toEpochMilli()
                TimeLine(if (choice == SnoozeChoice.LATER) R.drawable.ic_snooze else if (choice == SnoozeChoice.TOMORROW) R.drawable.ic_sun else R.drawable.ic_calendar, choice.label, shortMoment(millis)) { leave { onTime(millis) } }
            }
            HorizontalDivider(Modifier.padding(horizontal = 20.dp, vertical = 4.dp), color = MaterialTheme.colorScheme.outlineVariant)
            TimeLine(R.drawable.ic_calendar, "Datum und Uhrzeit wählen", null) { picking = true }
        }
        if (picking) PickMoment(current, onClose = { picking = false }) { leave { onTime(it) } }
    }
}

/** Erst der Tag, dann die Uhrzeit. Was schon vorbei ist, lässt sich nicht wählen. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PickMoment(current: Long?, onClose: () -> Unit, onPicked: (Long) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val zone = ZoneId.systemDefault()
    val start = remember { current?.let { Instant.ofEpochMilli(it).atZone(zone).toLocalDateTime() } ?: LocalDate.now().plusDays(1).atTime(8, 0) }
    var day by rememberSaveable { mutableStateOf<Long?>(null) }
    val chosen = day
    if (chosen == null) {
        val dates = rememberDatePickerState(
            initialSelectedDateMillis = start.toLocalDate().atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli(),
            selectableDates = object : SelectableDates {
                override fun isSelectableDate(utcTimeMillis: Long) = utcTimeMillis >= LocalDate.now().atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()

                override fun isSelectableYear(year: Int) = year >= LocalDate.now().year
            },
        )
        val look = DatePickerDefaults.colors(containerColor = colors.surfaceContainerLow)
        DatePickerDialog(
            onDismissRequest = onClose,
            confirmButton = { DialogButton("Weiter", enabled = dates.selectedDateMillis != null) { day = dates.selectedDateMillis } },
            dismissButton = { DialogButton("Abbrechen", onClick = onClose) }, colors = look,
        ) { DatePicker(dates, colors = look) }
    } else {
        val date = Instant.ofEpochMilli(chosen).atZone(ZoneOffset.UTC).toLocalDate()
        val time = rememberTimePickerState(start.hour, start.minute, is24Hour = DateFormat.is24HourFormat(LocalContext.current))
        val at = date.atTime(LocalTime.of(time.hour, time.minute)).atZone(zone).toInstant().toEpochMilli()
        AlertDialog(
            onDismissRequest = onClose,
            title = { Text("Um wie viel Uhr?", style = MaterialTheme.typography.titleLarge) },
            text = { Box(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), contentAlignment = Alignment.Center) { TimePicker(time) } },
            confirmButton = { DialogButton("Fertig", enabled = at > System.currentTimeMillis()) { onPicked(at) } },
            dismissButton = { DialogButton("Zurück") { day = null } },
            containerColor = colors.surfaceContainerLow,
        )
    }
}

@Composable
internal fun DialogButton(label: String, enabled: Boolean = true, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    TextButton(onClick, enabled = enabled) { Text(label, style = MaterialTheme.typography.labelLarge, color = if (enabled) colors.onPrimaryContainer else colors.onSurfaceVariant) }
}

/** Dieselben Zeiten wie in der Weboberfläche, höchstens 30 Tage. */
@Composable
private fun MuteSheet(folder: FolderEntity, onClose: () -> Unit, onUntil: (Long) -> Unit) {
    Sheet(onClose) { leave ->
        Column(Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle("„${folder.name}“ stummschalten", "Neue Mails darin melden sich so lange nicht, auf keinem Gerät.")
            for ((label, minutes) in MUTES) {
                val until = remember { System.currentTimeMillis() + minutes * 60_000L }
                TimeLine(R.drawable.ic_bell_off, label, shortMoment(until)) { leave { onUntil(until) } }
            }
            val tomorrow = remember { ZonedDateTime.now().plusDays(1).withHour(8).withMinute(0).withSecond(0).withNano(0).toInstant().toEpochMilli() }
            TimeLine(R.drawable.ic_bell_off, "Bis morgen früh", shortMoment(tomorrow)) { leave { onUntil(tomorrow) } }
        }
    }
}

private val MUTES = listOf("30 Minuten" to 30, "1 Stunde" to 60, "2 Stunden" to 120, "4 Stunden" to 240, "8 Stunden" to 480, "24 Stunden" to 1440)

/** Wohin? Zuletzt benutzte Ordner zuerst, dann alle mit ihrem Weg. */
@Composable
private fun MoveSheet(app: HmeljApplication, sheet: SortSheet.Move, onClose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val all by remember { app.mails.folders() }.collectAsStateWithLifecycle(emptyList())
    val recent by app.prefs.recentTargets.collectAsStateWithLifecycle()
    val field = rememberTextFieldState()
    val search = field.text.toString()
    val folders = remember(all, sheet) { all.filter { it.accountId == sheet.accountId && !it.system && canReceive(it) && it.id !in sheet.view.folders } }
    val byPath = remember(all, sheet) { all.filter { it.accountId == sheet.accountId }.associateBy { it.path } }
    Sheet(onClose) { leave ->
        Column(Modifier.fillMaxHeight().imePadding().navigationBarsPadding()) {
            SheetTitle(if (sheet.rows.size == 1) "Verschieben nach" else "${sheet.rows.size} Mails verschieben nach", null)
            FolderSearchField(field, Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
            val choose: (FolderEntity) -> Unit = { folder -> leave { app.sorter.perform(Wish(Doing.MOVE, sheet.rows, sheet.view, target = folder.id, replaces = sheet.replaces)) } }
            LazyColumn(Modifier.weight(1f).padding(top = 8.dp)) {
                if (search.isBlank()) {
                    val latest = recent.mapNotNull { id -> folders.firstOrNull { it.id == id } }.take(RECENT)
                    if (latest.isNotEmpty()) {
                        item(key = "zuletzt") { Heading("Zuletzt benutzt") }
                        items(latest, key = { "z${it.id}" }) { FolderHitLine(FolderHit(it, wayTo(it, byPath)), "") { choose(it) } }
                        item(key = "alle") { Heading("Alle Ordner") }
                    }
                }
                val hits = if (search.isBlank()) folders.filter { !it.hidden }.map { FolderHit(it, wayTo(it, byPath)) } else findFolders(folders, search)
                items(hits, key = { it.folder.id }) { FolderHitLine(it, search) { choose(it.folder) } }
                if (hits.isEmpty()) item { Text("Kein Ordner heißt so", Modifier.padding(20.dp), style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant) }
            }
        }
    }
}

/** In „Alle Nachrichten“, „Markiert“ und Entwürfe legt niemand etwas von Hand. */
private fun canReceive(folder: FolderEntity) = folder.role !in setOf(FolderRole.ALL, FolderRole.FLAGGED, FolderRole.IMPORTANT, FolderRole.DRAFTS)

@Composable
private fun Heading(text: String) = Text(
    text, Modifier.padding(start = 20.dp, top = 12.dp, end = 20.dp, bottom = 4.dp).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

private const val RECENT = 5
