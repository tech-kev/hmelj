package com.hmelj.app.data.compose

import java.time.DayOfWeek
import java.time.LocalTime
import java.time.ZonedDateTime
import java.time.temporal.TemporalAdjusters

/** Die festen Zeiten bei „Später senden“ (DESIGN.md 7.20). Fallen zwei zusammen, bleibt die erste. */
object SendTimes {
    data class Choice(val label: String, val at: ZonedDateTime)

    fun choices(now: ZonedDateTime): List<Choice> {
        fun at(day: ZonedDateTime, hour: Int) = day.with(LocalTime.of(hour, 0))
        // In drei Stunden zur vollen Stunde, aber nicht mitten in der Nacht.
        val later = now.plusHours(3).let { if (it.minute == 0 && it.second == 0 && it.nano == 0) it else it.plusHours(1).withMinute(0).withSecond(0).withNano(0) }
        val tomorrow = now.plusDays(1)
        return listOfNotNull(
            Choice("Heute später", later).takeIf { later.toLocalDate() == now.toLocalDate() && later.hour <= 21 },
            Choice("Morgen früh", at(tomorrow, 8)),
            Choice("Morgen Nachmittag", at(tomorrow, 13)),
            Choice("Montag früh", at(now.with(TemporalAdjusters.next(DayOfWeek.MONDAY)), 8)),
        ).distinctBy { it.at.toInstant() }
    }
}
