package com.hmelj.app.data.session

import android.app.UiModeManager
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

/** Was eine Wischgeste tut. */
enum class SwipeAction { ARCHIVE, DELETE, READ, SNOOZE, NONE }

/** Wohin es geht, wenn die offene Mail weggeräumt ist. */
enum class AfterRemoval { LIST, NEXT }

/** Farbschema der App. */
enum class ThemeChoice(val label: String, private val mode: Int) {
    SYSTEM("Wie Android", UiModeManager.MODE_NIGHT_AUTO),
    LIGHT("Hell", UiModeManager.MODE_NIGHT_NO),
    DARK("Dunkel", UiModeManager.MODE_NIGHT_YES),
    ;

    /** Android merkt es sich selbst und zeigt schon den Startbildschirm in der richtigen Farbe. */
    fun apply(context: Context) = context.getSystemService(UiModeManager::class.java).setApplicationNightMode(mode)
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

    private val scheme = MutableStateFlow(prefs.getString(THEME, null)?.let { name -> ThemeChoice.entries.firstOrNull { it.name == name } } ?: ThemeChoice.SYSTEM)
    val theme: StateFlow<ThemeChoice> = scheme

    fun setTheme(value: ThemeChoice) {
        prefs.edit { putString(THEME, value.name) }
        scheme.value = value
    }

    private val darken = MutableStateFlow(prefs.getBoolean(DARKEN, true))

    /** Im dunklen Farbschema auch helle Mails dunkel zeigen. */
    val darkenMails: StateFlow<Boolean> = darken

    fun setDarkenMails(value: Boolean) {
        prefs.edit { putBoolean(DARKEN, value) }
        darken.value = value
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

    private val toLeft = MutableStateFlow(swipe(TO_LEFT, SwipeAction.ARCHIVE))
    private val toRight = MutableStateFlow(swipe(TO_RIGHT, SwipeAction.DELETE))

    /** Von rechts nach links. */
    val swipeLeft: StateFlow<SwipeAction> = toLeft

    /** Von links nach rechts. */
    val swipeRight: StateFlow<SwipeAction> = toRight

    fun setSwipeLeft(value: SwipeAction) {
        prefs.edit { putString(TO_LEFT, value.name) }
        toLeft.value = value
    }

    fun setSwipeRight(value: SwipeAction) {
        prefs.edit { putString(TO_RIGHT, value.name) }
        toRight.value = value
    }

    private fun swipe(key: String, standard: SwipeAction) = prefs.getString(key, null)?.let { name -> SwipeAction.entries.firstOrNull { it.name == name } } ?: standard

    private val after = MutableStateFlow(if (prefs.getString(AFTER_REMOVAL, null) == AfterRemoval.NEXT.name) AfterRemoval.NEXT else AfterRemoval.LIST)
    val afterRemoval: StateFlow<AfterRemoval> = after

    fun setAfterRemoval(value: AfterRemoval) {
        prefs.edit { putString(AFTER_REMOVAL, value.name) }
        after.value = value
    }

    private val targets = MutableStateFlow(prefs.getString(TARGETS, "").orEmpty().split(',').mapNotNull { it.toLongOrNull() })

    /** Ordner, in die zuletzt verschoben wurde, der neueste zuerst. */
    val recentTargets: StateFlow<List<Long>> = targets

    fun addTarget(folderId: Long) {
        val now = (listOf(folderId) + (targets.value - folderId)).take(TARGETS_KEPT)
        prefs.edit { putString(TARGETS, now.joinToString(",")) }
        targets.value = now
    }

    /** Gescheiterte Aktionen, auf die schon eine Leiste hingewiesen hat. */
    var announcedFailures: Set<String>
        get() = prefs.getStringSet(ANNOUNCED, null).orEmpty()
        set(value) = prefs.edit { putStringSet(ANNOUNCED, value) }

    /** Nicht verschickte Mails, auf die schon eine Leiste hingewiesen hat. */
    var announcedMails: Set<String>
        get() = prefs.getStringSet(ANNOUNCED_MAILS, null).orEmpty()
        set(value) = prefs.edit { putStringSet(ANNOUNCED_MAILS, value) }

    /** Jeder Entwurf mit einem eigenen Fenster, auch unter anderen. Die Fenster bleiben stehen, wenn Android die App beendet. */
    val heldDrafts: Set<Long> get() = prefs.getStringSet(HELD_DRAFTS, null).orEmpty().mapTo(HashSet()) { it.toLong() }

    @Synchronized
    fun holdDraft(id: Long) = prefs.edit { putStringSet(HELD_DRAFTS, (heldDrafts + id).mapTo(HashSet()) { "$it" }) }

    @Synchronized
    fun releaseDraft(id: Long) = prefs.edit { putStringSet(HELD_DRAFTS, (heldDrafts - id).mapTo(HashSet()) { "$it" }) }

    /** Die App beginnt von vorn, kein Fenster kommt wieder. */
    @Synchronized
    fun releaseDrafts() = prefs.edit { remove(HELD_DRAFTS) }

    /** Meldet sich jemand anderes an: Was hier gesucht wurde und wohin Mails wanderten, geht ihn nichts an. */
    fun forgetUser() {
        prefs.edit { remove(SEARCHES).remove(TARGETS).remove(ANNOUNCED).remove(ANNOUNCED_MAILS).remove(HELD_DRAFTS) }
        searches.value = emptyList()
        targets.value = emptyList()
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
        private const val THEME = "farbschema"
        private const val DARKEN = "mails-abdunkeln"
        private const val SEARCHES = "suchen"
        private const val SEARCHES_KEPT = 8
        private const val TO_LEFT = "nach-links"
        private const val TO_RIGHT = "nach-rechts"
        private const val AFTER_REMOVAL = "danach"
        private const val TARGETS = "ziele"
        private const val TARGETS_KEPT = 20
        private const val ANNOUNCED = "angesagt"
        private const val ANNOUNCED_MAILS = "angesagte-mails"
        private const val HELD_DRAFTS = "offene-entwuerfe"
        private const val DOWNLOAD = "laden"
        private const val STARTS = "kaltstarts"
        private const val STARTS_KEPT = 10
    }
}
