package com.hmelj.app.ui.sort

import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.Receipt
import com.hmelj.app.ui.settings.number
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeFormatterBuilder
import java.time.temporal.ChronoField
import java.time.temporal.ChronoUnit
import java.util.Locale

/** Was die Leiste nach einer Aktion sagt. Mehrere Belege sind dieselbe Aktion, nacheinander. */
fun doneText(receipts: List<Receipt>, today: LocalDate = LocalDate.now(), zone: ZoneId = ZoneId.systemDefault()): String {
    val last = receipts.last()
    // Zurückgestelltes, dessen Mail die App nicht kennt, zählt trotzdem.
    val count = receipts.sumOf { it.count.coerceAtLeast(1) }
    val conversation = count > 1 && receipts.size == 1 && last.conversation
    /** [thread]: dasselbe über „Unterhaltung mit 9 Mails“, also in der Einzahl. */
    fun text(one: String, many: String, thread: String = many) = when {
        count == 1 -> one
        conversation -> "Unterhaltung mit ${number(count)} Mails $thread"
        else -> "${number(count)} Mails $many"
    }
    return when (last.doing) {
        Doing.ARCHIVE -> text("Archiviert", "archiviert")
        Doing.UNARCHIVE -> text("Zurück in den Posteingang gelegt", "zurück in den Posteingang gelegt")
        Doing.DELETE -> text("In den Papierkorb gelegt", "in den Papierkorb gelegt")
        // Ohne Netz liegt es noch im Postausgang und lässt sich dort abbrechen.
        Doing.DELETE_FOR_GOOD -> text("Wird endgültig gelöscht", "werden endgültig gelöscht", "wird endgültig gelöscht")
        Doing.MOVE -> text("Verschoben", "verschoben") + last.folderName?.let { " nach „$it“" }.orEmpty()
        Doing.SPAM -> text("Als Spam gemeldet", "als Spam gemeldet")
        Doing.NOT_SPAM -> text("Kein Spam, liegt im Posteingang", "sind kein Spam und liegen im Posteingang", "ist kein Spam und liegt im Posteingang")
        Doing.READ -> text("Als gelesen markiert", "als gelesen markiert")
        Doing.UNREAD -> text("Als ungelesen markiert", "als ungelesen markiert")
        Doing.STAR -> text("Markiert", "markiert")
        Doing.UNSTAR -> text("Markierung entfernt", "nicht mehr markiert")
        Doing.SNOOZE, Doing.RESNOOZE -> text("Zurückgestellt", "zurückgestellt") + last.wakeAt?.let { " bis ${shortMoment(it, today, zone)}" }.orEmpty()
        Doing.WAKE -> text("Zurückgeholt", "zurückgeholt")
        Doing.RETURNED_DONE -> text("Abgehakt", "abgehakt")
    }
}

/** „archivieren“, für Fragen und den Postausgang. */
fun verb(doing: Doing): String = when (doing) {
    Doing.ARCHIVE -> "archivieren"
    Doing.UNARCHIVE -> "zurück in den Posteingang legen"
    Doing.DELETE -> "löschen"
    Doing.DELETE_FOR_GOOD -> "endgültig löschen"
    Doing.MOVE -> "verschieben"
    Doing.SPAM -> "als Spam melden"
    Doing.NOT_SPAM -> "als „Kein Spam“ melden"
    Doing.READ -> "als gelesen markieren"
    Doing.UNREAD -> "als ungelesen markieren"
    Doing.STAR -> "markieren"
    Doing.UNSTAR -> "Markierung entfernen"
    Doing.SNOOZE -> "zurückstellen"
    Doing.RESNOOZE -> "neu zurückstellen"
    Doing.WAKE -> "zurückholen"
    Doing.RETURNED_DONE -> "abhaken"
}

/** Derselbe Name als Überschrift: „Archivieren“. */
fun nameOf(doing: Doing): String = when (doing) {
    Doing.UNSTAR -> "Markierung entfernen"
    Doing.RESNOOZE -> "Zeit ändern"
    else -> verb(doing).replaceFirstChar { it.titlecase(Locale.GERMAN) }
}

/** „heute, 18:00“, „Fr, 08:00“, ab einer Woche „Fr, 08.01., 08:00“. */
fun shortMoment(millis: Long, today: LocalDate = LocalDate.now(), zone: ZoneId = ZoneId.systemDefault()): String {
    val at = Instant.ofEpochMilli(millis).atZone(zone)
    val days = ChronoUnit.DAYS.between(today, at.toLocalDate())
    return when {
        days == 0L -> "heute, ${CLOCK.format(at)}"
        days in 1..6 -> SHORT.format(at)
        at.year == today.year || days in 1..330 -> DATED.format(at)
        else -> YEARED.format(at)
    }
}

/** Mitten im Satz: „morgen um 08:00 Uhr“, „am Montag um 08:00 Uhr“, „am 22. Januar um 08:00 Uhr“. */
fun longMoment(millis: Long, today: LocalDate = LocalDate.now(), zone: ZoneId = ZoneId.systemDefault()): String {
    val at = Instant.ofEpochMilli(millis).atZone(zone)
    val day = when (ChronoUnit.DAYS.between(today, at.toLocalDate())) {
        0L -> "heute"
        1L -> "morgen"
        in 2..6 -> "am ${WEEKDAY.format(at)}"
        else -> "am ${LONG_DAY.format(at)}"
    }
    return "$day um ${CLOCK.format(at)} Uhr"
}

/** Überschrift eines Tages, der noch kommt: „Morgen“, „Montag, 4. Januar“. */
fun dayHeading(millis: Long, today: LocalDate = LocalDate.now(), zone: ZoneId = ZoneId.systemDefault()): String {
    val day = Instant.ofEpochMilli(millis).atZone(zone).toLocalDate()
    return when {
        day.isBefore(today) -> "Überfällig"
        day == today -> "Heute"
        day == today.plusDays(1) -> "Morgen"
        day.year == today.year || day.isBefore(today.plusMonths(11)) -> HEADING.format(day)
        else -> HEADING_YEAR.format(day)
    }
}

private val WEEKDAY = DateTimeFormatter.ofPattern("EEEE", Locale.GERMAN)
private val LONG_DAY = DateTimeFormatter.ofPattern("d. MMMM", Locale.GERMAN)
private val HEADING = DateTimeFormatter.ofPattern("EEEE, d. MMMM", Locale.GERMAN)
private val HEADING_YEAR = DateTimeFormatter.ofPattern("EEEE, d. MMMM yyyy", Locale.GERMAN)

// DateTimeFormatter hängt deutschen Kurznamen sonst je nach Android einen Punkt an.
private val DAYS = mapOf(1L to "Mo", 2L to "Di", 3L to "Mi", 4L to "Do", 5L to "Fr", 6L to "Sa", 7L to "So")
private val CLOCK = DateTimeFormatter.ofPattern("HH:mm")
private fun withDay(pattern: String) =
    DateTimeFormatterBuilder().appendText(ChronoField.DAY_OF_WEEK, DAYS).appendPattern(pattern).toFormatter(Locale.GERMAN)
private val SHORT = withDay("', 'HH:mm")
private val DATED = withDay("', 'dd.MM., HH:mm")
private val YEARED = withDay("', 'dd.MM.yyyy, HH:mm")
