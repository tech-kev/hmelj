package com.hmelj.app

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.onFirst
import androidx.lifecycle.Lifecycle
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.session.AppLock
import com.hmelj.app.data.session.LockDelay
import com.hmelj.app.push.OpenRequest
import com.hmelj.app.ui.settings.lock
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.robolectric.Shadows.shadowOf

/** Die App-Sperre (A03): Kein Weg führt an ihr vorbei, und dahinter geht nichts verloren. */
class LockTest : ScreenFixture() {
    override fun fill() {
        server.folder("INBOX")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient", date = System.currentTimeMillis() - 3_600_000))
        secure(true)
    }

    private fun secure(on: Boolean) = shadowOf(app.getSystemService(KeyguardManager::class.java)).setIsDeviceSecure(on)

    private fun leaveAndReturn() {
        scenario!!.moveToState(Lifecycle.State.CREATED)
        later()
        scenario!!.moveToState(Lifecycle.State.RESUMED)
        later()
    }

    private fun awaitLocked() {
        awaitText("hmelj ist gesperrt")
        for (secret in listOf("Trient", "Nora", "Entwürfe", "K suchen", "Geheim")) assertFalse(secret, isShown(secret))
    }

    // Die Regeln für sich

    private var now = 1_000_000L
    private fun lockOf(isSecure: () -> Boolean = { true }) = AppLock(app, { now }, isSecure)

    @Test
    fun `Ab Werk ist sie aus, und eingeschaltet beginnt jeder Prozess gesperrt`() {
        val first = lockOf()
        assertFalse(first.enabled.value)
        first.left()
        first.returned()
        assertFalse(first.locked.value)
        first.setEnabled(true)
        assertFalse("Wer sie einschaltet, ist schon drin", first.locked.value)
        assertTrue(lockOf().locked.value)
    }

    @Test
    fun `Nach dem Verlassen bleibt sie so lange offen wie gewählt`() {
        val lock = lockOf()
        lock.setEnabled(true)
        lock.left()
        assertTrue("Ab Werk sofort", lock.locked.value)
        lock.unlocked()
        for (delay in LockDelay.entries.drop(1)) {
            lock.setDelay(delay)
            lock.left()
            now += delay.millis - 1
            lock.returned()
            assertFalse(delay.label, lock.locked.value)
            lock.left()
            now += delay.millis
            lock.returned()
            assertTrue(delay.label, lock.locked.value)
            lock.unlocked()
        }
        assertEquals(LockDelay.FIFTEEN_MINUTES, lockOf().delay.value)
    }

    @Test
    fun `Ohne Bildschirmsperre lässt sie sich nicht einschalten und sperrt niemanden aus`() {
        var isSecure = false
        val lock = lockOf { isSecure }
        lock.setEnabled(true)
        assertFalse(lock.enabled.value)
        isSecure = true
        lock.setEnabled(true)
        lock.left()
        assertTrue(lock.locked.value)
        isSecure = false
        lock.returned()
        assertFalse(lock.locked.value)
        assertFalse(lockOf { isSecure }.locked.value)
    }

    // Auf dem Bildschirm

    @Test
    fun `Nach dem Verlassen steht nur die Sperrseite da, danach geht es an derselben Stelle weiter`() {
        app.lock.setEnabled(true)
        launch()
        awaitText("Reise nach Trient")
        tap("Ordner")
        awaitText("Einstellungen")
        leaveAndReturn()
        awaitLocked()
        picture("gesperrt")
        scenario!!.recreate()
        awaitLocked()
        app.lock.unlocked()
        awaitText("Reise nach Trient")
    }

    @Test
    fun `Geteiltes, mailto und Benachrichtigung warten hinter der Sperre`() {
        app.lock.setEnabled(true)
        launch()
        awaitText("Reise nach Trient")
        scenario!!.moveToState(Lifecycle.State.CREATED)
        later()
        assertTrue(app.lock.locked.value)
        scenario!!.onActivity { it.startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:kim@post.example?subject=Geheim")).setClass(app, MainActivity::class.java)) }
        app.outgoing.write(Prefill(to = "kim@post.example", subject = "Geheim"))
        scenario!!.moveToState(Lifecycle.State.RESUMED)
        repeat(20) { later() }
        awaitLocked()
        app.lock.unlocked()
        awaitText("Geheim")
    }

    @Test
    fun `Auch aus einer Benachrichtigung öffnet sich erst die Sperre`() {
        app.lock.setEnabled(true)
        launch()
        awaitText("Reise nach Trient")
        scenario!!.moveToState(Lifecycle.State.CREATED)
        app.push.open(OpenRequest(null, null, null, null, OpenRequest.SCHEDULED))
        scenario!!.moveToState(Lifecycle.State.RESUMED)
        repeat(20) { later() }
        awaitText("hmelj ist gesperrt")
        assertFalse(isShown("Geplant"))
        app.lock.unlocked()
        awaitText("Geplant")
    }

    @Test
    fun `Eine angefangene Mail übersteht Sperren und Drehen`() {
        app.lock.setEnabled(true)
        app.outgoing.write(Prefill(to = "kim@post.example", subject = "Geheim", text = "Halber Satz"))
        launch()
        awaitBody("Halber Satz")
        leaveAndReturn()
        awaitLocked()
        scenario!!.recreate()
        awaitLocked()
        app.lock.unlocked()
        awaitBody("Halber Satz")
        assertEquals("Geheim", runBlocking { app.database.drafts().all() }.single().subject)
    }

    @Test
    fun `Die Seite schaltet ein, wählt die Zeit und sagt, was fehlt`() {
        secure(false)
        launch()
        awaitText("Reise nach Trient")
        tap("Ordner")
        awaitText("Einstellungen")
        tap("Einstellungen")
        awaitText("In der App")
        tap("App-Sperre")
        awaitText("Richte zuerst eine Bildschirmsperre in Android ein")
        compose.onAllNodes(isToggleable()).onFirst().assertIsNotEnabled()
        secure(true)
        leaveAndReturn()
        awaitText("Öffnet nur mit Fingerabdruck, Gesicht oder der PIN des Handys")
        tap("hmelj sperren")
        awaitText("Sperren nach dem Verlassen")
        tap("Nach 5 Minuten")
        picture("app-sperre")
        assertEquals(LockDelay.FIVE_MINUTES, app.lock.delay.value)
        assertTrue(app.getSharedPreferences("sperre", Context.MODE_PRIVATE).getBoolean("an", false))
        lock(app, false)
        assertFalse(app.lock.enabled.value)
    }
}
