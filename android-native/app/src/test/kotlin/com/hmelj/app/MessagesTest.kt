package com.hmelj.app

import com.hmelj.app.ui.sort.Message
import com.hmelj.app.ui.sort.Messages
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MessagesTest {
    private val clock = TestCoroutineScheduler()
    private val messages = Messages(CoroutineScope(StandardTestDispatcher(clock)), null)
    private var pressed = 0

    private fun undoable(text: String) = Message(text, "Rückgängig") { pressed++ }

    @Test
    fun `Solange die Leiste verblasst, wirkt ihr Knopf noch, aber nur einmal`() {
        val message = undoable("Archiviert")
        messages.show(message)
        clock.advanceTimeBy(8_001)
        assertNull(messages.current.value)
        messages.press(message)
        messages.press(message)
        assertEquals(1, pressed)
    }

    @Test
    fun `Eine neue Leiste löst die alte samt Knopf ab`() {
        val old = undoable("Archiviert")
        val next = undoable("Gelöscht")
        messages.show(old)
        messages.show(next)
        messages.press(old)
        assertEquals(0, pressed)
        assertEquals(next, messages.current.value)
    }
}
