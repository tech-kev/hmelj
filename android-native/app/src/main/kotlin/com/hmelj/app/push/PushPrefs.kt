package com.hmelj.app.push

import android.content.Context
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** Was dieses Handy über Benachrichtigungen weiß und was für es eingestellt ist. */
class PushPrefs(context: Context) {
    private val prefs = context.getSharedPreferences("benachrichtigungen", Context.MODE_PRIVATE)

    /** Die letzte Meldung, die dieses Handy verarbeitet hat. Null: noch keine, dann gilt der Stand des Servers. */
    var cursor: Long?
        get() = prefs.getLong(CURSOR, -1).takeIf { it >= 0 }
        // Sofort auf die Platte: Sonst käme nach einem Abbruch dieselbe Meldung noch einmal.
        set(value) = prefs.edit(commit = true) { if (value == null) remove(CURSOR) else putLong(CURSOR, value) }

    private val silentAccounts = MutableStateFlow(prefs.getStringSet(SILENT, null).orEmpty().toSet())

    /** Konten, von denen dieses Handy nichts meldet. */
    val silent: StateFlow<Set<String>> = silentAccounts

    fun setSilent(accountId: String, silent: Boolean) {
        val now = if (silent) silentAccounts.value + accountId else silentAccounts.value - accountId
        prefs.edit { putStringSet(SILENT, now) }
        silentAccounts.value = now
    }

    private val content = MutableStateFlow(prefs.getBoolean(CONTENT, true))

    /** „Betreff und Vorschau zeigen“. */
    val showContent: StateFlow<Boolean> = content

    fun setShowContent(show: Boolean) {
        prefs.edit { putBoolean(CONTENT, show) }
        content.value = show
    }

    private val counter = MutableStateFlow(prefs.getBoolean(COUNTER, true))

    /** „Zähler am App-Symbol“. */
    val showCounter: StateFlow<Boolean> = counter

    fun setShowCounter(show: Boolean) {
        prefs.edit { putBoolean(COUNTER, show) }
        counter.value = show
    }

    private val latest = MutableStateFlow(prefs.getLong(LATEST, 0).takeIf { it > 0 })

    /** Wann zuletzt etwas gemeldet wurde. */
    val lastShown: StateFlow<Long?> = latest

    fun shownAt(time: Long) {
        prefs.edit { putLong(LATEST, time) }
        latest.value = time
    }

    /** Ob Android schon einmal nach der Erlaubnis gefragt hat. */
    var asked: Boolean
        get() = prefs.getBoolean(ASKED, false)
        set(value) = prefs.edit { putBoolean(ASKED, value) }

    private val later = MutableStateFlow(prefs.getBoolean(BATTERY_LATER, false))

    /** Den Hinweis zum Akkusparen über der Liste hat der Nutzer weggelegt. Auf der Einstellungsseite bleibt er. */
    val batteryLater: StateFlow<Boolean> = later

    fun postponeBattery() {
        prefs.edit { putBoolean(BATTERY_LATER, true) }
        later.value = true
    }

    /** Meldet sich jemand anderes an: Seine Konten und sein Verlauf am Server sind andere. */
    fun forgetUser() {
        prefs.edit(commit = true) {
            remove(CURSOR)
            remove(SILENT)
            remove(LATEST)
        }
        silentAccounts.value = emptySet()
        latest.value = null
    }

    private companion object {
        const val CURSOR = "stand"
        const val SILENT = "stumm"
        const val CONTENT = "inhalt"
        const val COUNTER = "zaehler"
        const val LATEST = "zuletzt"
        const val ASKED = "gefragt"
        const val BATTERY_LATER = "akku-spaeter"
    }
}
