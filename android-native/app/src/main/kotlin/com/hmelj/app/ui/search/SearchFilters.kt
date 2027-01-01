package com.hmelj.app.ui.search

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DatePickerDefaults
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.DateRangePicker
import androidx.compose.material3.DateRangePickerDefaults
import androidx.compose.material3.DisplayMode
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.Text
import androidx.compose.material3.rememberDateRangePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.hmelj.app.R
import com.hmelj.app.data.compose.Suggestion
import com.hmelj.app.data.search.Period
import com.hmelj.app.data.search.SearchText
import com.hmelj.app.ui.folders.wayTo
import com.hmelj.app.ui.list.Chip
import com.hmelj.app.ui.list.ChoiceChip
import com.hmelj.app.ui.mail.HmeljMenu
import com.hmelj.app.ui.mail.MenuEntry
import com.hmelj.app.ui.sort.DialogButton
import com.hmelj.app.ui.sort.Sheet
import com.hmelj.app.ui.sort.SheetTitle
import com.hmelj.app.ui.sort.TimeLine
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** Die Auswahlen unter dem Suchfeld. Was sich in der Suchsprache sagen lässt, schreiben sie in den Suchtext. */
@Composable
internal fun SearchFilters(text: String, scope: SearchScope, viewModel: SearchViewModel) {
    var accountsOpen by remember { mutableStateOf(false) }
    var foldersOpen by remember { mutableStateOf(false) }
    var periodOpen by remember { mutableStateOf(false) }
    var fromOpen by rememberSaveable { mutableStateOf(false) }
    var daysOpen by rememberSaveable { mutableStateOf(false) }
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box {
            ChoiceChip(scope.account?.name ?: "Alle Konten", scope.account != null) { accountsOpen = true }
            HmeljMenu(
                accountsOpen, { accountsOpen = false },
                listOf(MenuEntry(R.drawable.ic_all_inboxes, "Alle Konten") { viewModel.chooseAccount(null) }) +
                    scope.accounts.map { account -> MenuEntry(R.drawable.ic_inbox, account.name, account.address) { viewModel.chooseAccount(account.id) } },
            )
        }
        Chip("Ungelesen", scope.unread, viewModel::toggleUnread)
        Chip("Mit Anhang", scope.withAttachment, viewModel::toggleAttachment)
        val from = remember(text) { SearchText.from(text) }
        ChoiceChip(if (from == null) "Von" else "Von ${short(from)}", from != null) { fromOpen = true }
        Box {
            val period = remember(text) { SearchText.periodLabel(text, DAY::format) }
            ChoiceChip(period ?: "Zeitraum", period != null) { periodOpen = true }
            HmeljMenu(
                periodOpen, { periodOpen = false },
                listOfNotNull(MenuEntry(R.drawable.ic_close, "Egal wann") { viewModel.choosePeriod(null) }.takeIf { period != null }) +
                    Period.entries.map { MenuEntry(R.drawable.ic_calendar, it.label) { viewModel.choosePeriod(it) } } + MenuEntry(R.drawable.ic_calendar, "Von und bis wählen") { daysOpen = true },
            )
        }
        Box {
            val named = remember(text) { SearchText.values(text, "in") }
            ChoiceChip(named.takeIf { it.isNotEmpty() }?.joinToString(", ") { word -> NAMED.firstOrNull { it.first == word.lowercase() }?.second ?: word } ?: scope.folder?.name ?: "Ordner", named.isNotEmpty() || scope.folder != null) { foldersOpen = true }
            val byPath = scope.folders.associateBy { it.path }
            HmeljMenu(
                foldersOpen, { foldersOpen = false },
                listOf(
                    MenuEntry(R.drawable.ic_all_inboxes, "Alle Ordner", "Ohne Papierkorb und Spam") { viewModel.chooseFolder(null) },
                    MenuEntry(R.drawable.ic_trash, "Auch Papierkorb und Spam") { viewModel.nameFolder("anywhere") },
                ) + if (scope.account == null) NAMED.drop(1).map { (word, name) -> MenuEntry(R.drawable.ic_folder, name) { viewModel.nameFolder(word) } }
                // Gleichnamige Ordner unterscheidet nur ihr Weg.
                else scope.folders.map { folder -> MenuEntry(R.drawable.ic_folder, folder.name, wayTo(folder, byPath)?.let { "In $it" }) { viewModel.chooseFolder(folder.id) } },
            )
        }
    }
    if (fromOpen) FromSheet(SearchText.from(text), viewModel, onClose = { fromOpen = false })
    if (daysOpen) DaysDialog(onClose = { daysOpen = false }) { first, last -> daysOpen = false; viewModel.chooseDays(first, last) }
}

/** Ordner, die es in jedem Konto gibt, auch wenn sie dort anders heißen. */
private val NAMED = listOf("anywhere" to "Auch Papierkorb und Spam", "inbox" to "Posteingang", "sent" to "Gesendet", "archive" to "Archiv", "drafts" to "Entwürfe", "trash" to "Papierkorb", "spam" to "Spam")
private val DAY = DateTimeFormatter.ofPattern("dd.MM.yyyy")

private fun short(text: String) = if (text.length > 28) text.take(27).trimEnd() + "…" else text

@Composable
private fun FromSheet(current: String?, viewModel: SearchViewModel, onClose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    var who by rememberSaveable { mutableStateOf(current.orEmpty()) }
    val people by produceState(emptyList<Suggestion>(), who) { value = viewModel.people(who) }
    val focus = remember { FocusRequester() }
    Sheet(onClose) { leave ->
        Column(Modifier.fillMaxHeight().imePadding().navigationBarsPadding()) {
            SheetTitle("Von wem?", null)
            val choose = { value: String -> if (value.isNotBlank()) leave { viewModel.chooseFrom(value.trim()) } }
            OutlinedTextField(
                who, { who = it }, Modifier.fillMaxWidth().padding(horizontal = 20.dp).focusRequester(focus), label = { Text("Name oder Adresse") }, singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), keyboardActions = KeyboardActions { choose(who) },
            )
            LazyColumn(Modifier.weight(1f).padding(top = 8.dp)) {
                if (current != null) item { TimeLine(R.drawable.ic_close, "Egal von wem", null) { leave { viewModel.chooseFrom(null) } } }
                if (who.isNotBlank()) item { TimeLine(R.drawable.ic_search, "„${who.trim()}“", null) { choose(who) } }
                items(people) { person ->
                    Row(
                        Modifier.fillMaxWidth().clickable(role = Role.Button) { choose(person.recipient.address) }.heightIn(min = 56.dp).padding(horizontal = 20.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(painterResource(R.drawable.ic_user), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
                        Column {
                            Text(person.recipient.label, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (person.detail.isNotEmpty()) Text(person.detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
        LaunchedEffect(Unit) { focus.requestFocus() }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DaysDialog(onClose: () -> Unit, onPicked: (LocalDate, LocalDate) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val look = DatePickerDefaults.colors(containerColor = colors.surfaceContainerLow)
    // Quer ist für den Kalender kein Platz, dort stehen zwei Felder zum Tippen.
    val low = LocalConfiguration.current.screenHeightDp < 480
    val days = rememberDateRangePickerState(
        initialDisplayMode = if (low) DisplayMode.Input else DisplayMode.Picker, yearRange = 1990..LocalDate.now().year,
        selectableDates = object : SelectableDates {
            override fun isSelectableDate(utcTimeMillis: Long) = utcTimeMillis <= LocalDate.now().atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
        },
    )
    fun day(millis: Long) = Instant.ofEpochMilli(millis).atZone(ZoneOffset.UTC).toLocalDate()
    DatePickerDialog(
        onDismissRequest = onClose,
        confirmButton = {
            val first = days.selectedStartDateMillis
            DialogButton("Übernehmen", enabled = first != null) { if (first != null) onPicked(day(first), day(days.selectedEndDateMillis ?: first)) }
        },
        dismissButton = { DialogButton("Abbrechen", onClick = onClose) }, colors = look,
    ) {
        DateRangePicker(
            days, Modifier.heightIn(max = 480.dp), colors = look, showModeToggle = !low,
            title = { Text("Zeitraum", Modifier.padding(start = 24.dp, top = 16.dp), style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant) },
            headline = {
                DateRangePickerDefaults.DateRangePickerHeadline(
                    days.selectedStartDateMillis, days.selectedEndDateMillis, days.displayMode, androidx.compose.material3.DatePickerDefaults.dateFormatter(yearSelectionSkeleton = "yMMMM", selectedDateSkeleton = "dMMM"),
                    Modifier.padding(start = 24.dp, end = 12.dp, bottom = 8.dp), contentColor = colors.onSurface,
                )
            },
        )
    }
}
