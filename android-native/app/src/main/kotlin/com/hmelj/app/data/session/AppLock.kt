package com.hmelj.app.data.session

import android.app.KeyguardManager
import android.content.Context
import android.os.SystemClock
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** Wie lange die App nach dem Verlassen noch offen bleibt. */
enum class LockDelay(val millis: Long, val label: String) {
    AT_ONCE(0, "Sofort"),
    ONE_MINUTE(60_000, "Nach 1 Minute"),
    FIVE_MINUTES(300_000, "Nach 5 Minuten"),
    FIFTEEN_MINUTES(900_000, "Nach 15 Minuten"),
}

/**
 * Die App-Sperre. Gesperrt beginnt jeder neue Prozess, gleich ob ihn der Nutzer, eine
 * Benachrichtigung oder eine andere App gestartet hat. Solange [locked] gilt, entsteht keine
 * Seite der App (`ui/lock/Locked`), und Benachrichtigungen nennen auch danach nur das Konto.
 *
 * @param clock Läuft auch im Schlaf des Handys weiter und lässt sich nicht verstellen.
 * @param secure Ob Android selbst eine Bildschirmsperre hat. Ohne sie gäbe es nichts, womit sich die App öffnen ließe.
 */
class AppLock(
    context: Context,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
    private val secure: () -> Boolean = { context.getSystemService(KeyguardManager::class.java).isDeviceSecure },
) {
    private val prefs = context.getSharedPreferences("sperre", Context.MODE_PRIVATE)
    private val on = MutableStateFlow(prefs.getBoolean(ON, false))
    private val wait = MutableStateFlow(LockDelay.entries.firstOrNull { it.name == prefs.getString(DELAY, null) } ?: LockDelay.AT_ONCE)
    private val shut = MutableStateFlow(on.value && secure())
    private var leftAt: Long? = null

    val enabled: StateFlow<Boolean> = on
    val delay: StateFlow<LockDelay> = wait
    val locked: StateFlow<Boolean> = shut

    /** Nach jedem Sperren fragt Android einmal von selbst, nach einem Abbruch erst wieder auf Antippen. */
    var asksByItself = true
        private set

    fun deviceIsSecure() = secure()

    fun setEnabled(value: Boolean) {
        if (value && !secure()) return
        // Sofort auf die Platte: Wer sperrt und die App gleich beendet, rechnet damit.
        prefs.edit(commit = true) { putBoolean(ON, value) }
        on.value = value
    }

    fun setDelay(value: LockDelay) {
        prefs.edit { putString(DELAY, value.name) }
        wait.value = value
    }

    /** Die App ist nicht mehr zu sehen. Drehen zählt nicht. */
    fun left() {
        if (!on.value || shut.value) return
        if (wait.value == LockDelay.AT_ONCE) lock() else leftAt = clock()
    }

    /** Die App ist wieder zu sehen, und zwar noch bevor etwas gezeichnet wird. */
    fun returned() {
        val since = leftAt
        leftAt = null
        // Wer die Bildschirmsperre von Android entfernt hat, kannte sie. Ohne sie käme er hier nie mehr hinein.
        if (shut.value && !secure()) return unlocked()
        if (on.value && since != null && clock() - since >= wait.value.millis) lock()
    }

    private fun lock() {
        if (!secure()) return
        asksByItself = true
        shut.value = true
    }

    /** Android hat Finger, Gesicht oder PIN erkannt. */
    fun unlocked() {
        shut.value = false
    }

    fun declined() {
        asksByItself = false
    }

    private companion object {
        const val ON = "an"
        const val DELAY = "nach"
    }
}
