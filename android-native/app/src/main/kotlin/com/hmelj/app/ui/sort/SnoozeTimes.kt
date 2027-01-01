package com.hmelj.app.ui.sort

import java.time.DayOfWeek
import java.time.ZonedDateTime
import java.time.temporal.TemporalAdjusters

enum class SnoozeChoice(val label: String) {
    LATER("Heute später"),
    TOMORROW("Morgen früh"),
    WEEKEND("Am Wochenende"),
    NEXT_WEEK("Nächste Woche"),
}

/** Dieselben Vorgaben wie in der Weboberfläche. */
object SnoozeTimes {
    private const val MORNING = 8
    private const val LATER_HOURS = 3L

    /** Danach wäre „heute später“ schon Nacht. */
    private const val LATER_UNTIL = 19

    fun choices(now: ZonedDateTime): List<Pair<SnoozeChoice, ZonedDateTime>> {
        fun morning(at: ZonedDateTime) = at.withHour(MORNING).withMinute(0).withSecond(0).withNano(0)
        fun next(day: DayOfWeek) = morning(now.with(TemporalAdjusters.nextOrSame(day))).let { if (it > now) it else morning(now.with(TemporalAdjusters.next(day))) }
        return listOfNotNull(
            (SnoozeChoice.LATER to now.plusHours(LATER_HOURS).withSecond(0).withNano(0)).takeIf { now.hour < LATER_UNTIL },
            SnoozeChoice.TOMORROW to morning(now.plusDays(1)),
            SnoozeChoice.WEEKEND to next(DayOfWeek.SATURDAY),
            SnoozeChoice.NEXT_WEEK to next(DayOfWeek.MONDAY),
        // Freitags ist das Wochenende morgen, sonntags die nächste Woche.
        ).distinctBy { it.second }
    }
}
