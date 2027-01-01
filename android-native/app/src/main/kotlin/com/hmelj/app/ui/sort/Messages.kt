package com.hmelj.app.ui.sort

import android.view.accessibility.AccessibilityManager
import com.hmelj.app.data.actions.Receipt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/** Was die Leiste unten gerade sagt. */
class Message(
    val text: String,
    val button: String? = null,
    /** Was „Rückgängig“ zurücknimmt, das Älteste zuerst. */
    val receipts: List<Receipt> = emptyList(),
    val onButton: () -> Unit = {},
)

/**
 * Die eine Leiste der App. Sie gehört keiner Seite: Rückgängig bleibt stehen, wenn der
 * Nutzer danach zurück zur Liste oder in ein anderes Konto geht.
 */
class Messages(private val scope: CoroutineScope, private val accessibility: AccessibilityManager?) {
    private val shown = MutableStateFlow<Message?>(null)
    val current: StateFlow<Message?> = shown
    private var timer: Job? = null

    /** Was sich noch antippen lässt: auch die Leiste, deren Zeit um ist, solange sie verblasst. */
    private var usable: Message? = null

    /** Wer mehr Zeit braucht, hat das in Android eingestellt. */
    @Synchronized
    fun show(message: Message) {
        timer?.cancel()
        usable = message
        shown.value = message
        val (wanted, flags) = if (message.button == null) SHORT_MS to AccessibilityManager.FLAG_CONTENT_TEXT
        else LONG_MS to (AccessibilityManager.FLAG_CONTENT_TEXT or AccessibilityManager.FLAG_CONTENT_CONTROLS)
        val time = accessibility?.getRecommendedTimeoutMillis(wanted, flags) ?: wanted
        timer = scope.launch {
            delay(time.toLong())
            shown.compareAndSet(message, null)
        }
    }

    fun say(text: String, button: String? = null, onButton: () -> Unit = {}) = show(Message(text, button, onButton = onButton))

    /** Der Knopf wurde angetippt. Ein zweites Antippen trifft nichts mehr. */
    fun press(message: Message) {
        synchronized(this) {
            if (usable !== message) return
            usable = null
            shown.compareAndSet(message, null)
        }
        message.onButton()
    }

    fun dismiss(message: Message) {
        shown.compareAndSet(message, null)
    }

    private companion object {
        const val SHORT_MS = 4_000
        const val LONG_MS = 8_000
    }
}
