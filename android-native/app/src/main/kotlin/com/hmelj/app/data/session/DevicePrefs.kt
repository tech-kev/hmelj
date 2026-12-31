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

    fun setDownload(value: DownloadChoice) {
        prefs.edit(commit = true) { putString(DOWNLOAD, value.name) }
        choice.value = value
    }

    fun addStartTime(millis: Int) {
        val times = (starts.value + millis).takeLast(STARTS_KEPT)
        prefs.edit { putString(STARTS, times.joinToString(",")) }
        starts.value = times
    }

    private companion object {
        const val DOWNLOAD = "laden"
        const val STARTS = "starts"
        const val STARTS_KEPT = 10
    }
}
