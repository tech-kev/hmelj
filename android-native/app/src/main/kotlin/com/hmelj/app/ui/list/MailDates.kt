package com.hmelj.app.ui.list

import com.hmelj.app.sync.NO_DATE
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters
import java.util.Locale

/** Überschriften und Zeitangaben der Liste, bezogen auf einen festen heutigen Tag. */
class MailDates(private val today: LocalDate, private val zone: ZoneId) {
    private val monday = today.with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))

    fun heading(millis: Long): String {
        if (millis == NO_DATE) return "Ohne Datum"
        val day = dayOf(millis)
        return when {
            // Was in der Zukunft liegt, hat eine falsch gehende Uhr: zu den neuesten.
            !day.isBefore(today) -> "Heute"
            day == today.minusDays(1) -> "Gestern"
            !day.isBefore(monday) -> "Diese Woche"
            !day.isBefore(monday.minusWeeks(1)) -> "Letzte Woche"
            day.year == today.year -> MONTH.format(day)
            else -> MONTH_YEAR.format(day)
        }
    }

    fun time(millis: Long): String {
        if (millis == NO_DATE) return ""
        val at = Instant.ofEpochMilli(millis).atZone(zone)
        val day = at.toLocalDate()
        return when {
            ChronoUnit.DAYS.between(day, today) in 0..1 -> TIME.format(at)
            !day.isBefore(monday) && day.isBefore(today) -> day.dayOfWeek.getDisplayName(TextStyle.SHORT, Locale.GERMAN).trimEnd('.')
            else -> dated(day)
        }
    }

    /** Das Jahr erst, wenn es ohne zu Verwechslungen käme. */
    private fun dated(day: LocalDate): String = (if (day.isAfter(today.minusMonths(11)) && day.isBefore(today.plusMonths(1))) DAY else DAY_YEAR).format(day)

    /** Tag und Uhrzeit für die offene Mail: „Heute, 08:52“, „22.12., 08:52“. */
    fun full(millis: Long): String {
        if (millis == NO_DATE) return "Ohne Datum"
        val at = Instant.ofEpochMilli(millis).atZone(zone)
        val day = when (val date = at.toLocalDate()) {
            today -> "Heute"
            today.minusDays(1) -> "Gestern"
            else -> dated(date)
        }
        return "$day, ${TIME.format(at)}"
    }

    /** Seit wann eine zurückgestellte Mail wieder da ist. */
    fun returned(millis: Long): String = when (dayOf(millis)) {
        today -> "zurück seit ${time(millis)}"
        today.minusDays(1) -> "zurück seit gestern"
        else -> "zurück seit ${DAY.format(dayOf(millis))}"
    }

    /** Für TalkBack: „Heute 09:38“ statt nur der Uhrzeit. */
    fun spoken(millis: Long): String = if (millis == NO_DATE) "Ohne Datum" else when (dayOf(millis)) {
        today, today.minusDays(1) -> "${heading(millis)} ${time(millis)}"
        else -> SPOKEN.format(dayOf(millis))
    }

    private fun dayOf(millis: Long) = Instant.ofEpochMilli(millis).atZone(zone).toLocalDate()

    private companion object {
        val TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")
        val DAY: DateTimeFormatter = DateTimeFormatter.ofPattern("dd.MM.")
        val DAY_YEAR: DateTimeFormatter = DateTimeFormatter.ofPattern("dd.MM.yyyy")
        val SPOKEN: DateTimeFormatter = DateTimeFormatter.ofPattern("d. MMMM yyyy", Locale.GERMAN)
        val MONTH: DateTimeFormatter = DateTimeFormatter.ofPattern("LLLL", Locale.GERMAN)
        val MONTH_YEAR: DateTimeFormatter = DateTimeFormatter.ofPattern("LLLL yyyy", Locale.GERMAN)
    }
}
