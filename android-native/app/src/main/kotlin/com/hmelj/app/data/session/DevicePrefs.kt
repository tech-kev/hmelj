package com.hmelj.app.data.session

import android.content.Context
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** Was mit dem Laden des ganzen Bestands ist. */
enum class DownloadChoice {
    /** Noch nicht gefragt. */
    ASK,
    LATER,
    ON,
    PAUSED,

    /** Angehalten, weil das Handy fast voll ist. */
    FULL,
}

/** Entscheidungen, die nur für dieses Handy gelten. */
class DevicePrefs(context: Context) {
    private val prefs = context.getSharedPreferences("geraet", Context.MODE_PRIVATE)
    private val choice = MutableStateFlow(prefs.getString(DOWNLOAD, null)?.let { name -> DownloadChoice.entries.firstOrNull { it.name == name } } ?: DownloadChoice.ASK)
    private val starts = MutableStateFlow(prefs.getString(STARTS, "").orEmpty().split(',').mapNotNull { it.toIntOrNull() })

    val download: StateFlow<DownloadChoice> = choice

    /** Dauer der letzten Starts bis zur sichtbaren Liste, in Millisekunden. */
    val startTimes: StateFlow<List<Int>> = starts

    private val mailText = MutableStateFlow(prefs.getInt(TEXT_SIZE, NORMAL_TEXT))

    /** Schriftgröße in Mails in sp, eine aus [TEXT_SIZES]. */
    val textSize: StateFlow<Int> = mailText

    fun setTextSize(value: Int) {
        prefs.edit { putInt(TEXT_SIZE, value) }
        mailText.value = value
    }

    private val searches = MutableStateFlow(prefs.getString(SEARCHES, "").orEmpty().split('\n').filter { it.isNotBlank() })

    /** „Zuletzt gesucht“, die neueste zuerst. */
    val recentSearches: StateFlow<List<String>> = searches

    fun addSearch(text: String) {
        val clean = text.replace('\n', ' ').trim()
        if (clean.isEmpty()) return
        val now = (listOf(clean) + searches.value.filterNot { it.equals(clean, ignoreCase = true) }).take(SEARCHES_KEPT)
        prefs.edit { putString(SEARCHES, now.joinToString("\n")) }
        searches.value = now
    }

    /** Meldet sich jemand anderes an: Was hier gesucht wurde, geht ihn nichts an. */
    fun forgetUser() {
        prefs.edit { remove(SEARCHES) }
        searches.value = emptyList()
    }

    fun setDownload(value: DownloadChoice) {
        prefs.edit(commit = true) { putString(DOWNLOAD, value.name) }
        choice.value = value
    }

    fun addStartTime(millis: Int) {
        val times = (starts.value + millis).takeLast(STARTS_KEPT)
        prefs.edit { putString(STARTS, times.joinToString(",")) }
        starts.value = times
    }

    companion object {
        val TEXT_SIZES = listOf(14 to "Klein", 16 to "Normal", 19 to "Groß", 22 to "Sehr groß")
        const val NORMAL_TEXT = 16
        private const val TEXT_SIZE = "textgroesse"
        private const val SEARCHES = "suchen"
        private const val SEARCHES_KEPT = 8
        private const val DOWNLOAD = "laden"
        private const val STARTS = "starts"
        private const val STARTS_KEPT = 10
    }
}
