package com.hmelj.app

import android.app.UiModeManager
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performScrollTo
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.data.session.ThemeChoice
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Einstellungen (A04) und die Seiten, die der Browser übernimmt (A05). */
class SettingsScreenTest : ScreenFixture() {
    private val changed = CopyOnWriteArrayList<String>()
    private var refuses = false

    override fun fill() {
        server.settings = """{"undoSendSeconds":45,"externalImages":"trusted","spaeter":{"x":1}}"""
        server.folder("INBOX")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient", date = System.currentTimeMillis() - 3_600_000))
        server.extra = { request ->
            if (request.url.encodedPath != "/api/settings" || request.method != "PUT") null
            else if (refuses) FakeServer.json(ServerJson.parseToJsonElement("""{"error":"x"}"""), 400)
            else {
                val body = request.body!!.utf8()
                changed += body
                server.settings = JsonObject(ServerJson.parseToJsonElement(server.settings).jsonObject + ServerJson.parseToJsonElement(body).jsonObject).toString()
                FakeServer.json(ServerJson.parseToJsonElement(server.settings))
            }
        }
    }

    private fun open(vararg path: String) {
        launch()
        awaitText("Reise nach Trient")
        tap("Ordner")
        awaitText("Einstellungen")
        scrollTap("Einstellungen")
        awaitText("In der App")
        path.forEach(::scrollTap)
    }

    /** Auch was erst nach dem Rollen zu sehen ist. */
    private fun scrollTap(text: String) {
        awaitText(text)
        runCatching { node(text).performScrollTo() }
        tap(text)
    }

    private fun switch(text: String) = compose.onAllNodes(isToggleable() and hasText(text)).onFirst()

    @Test
    fun `Die Übersicht nennt zu jedem Punkt den Stand`() {
        open()
        picture("einstellungen")
        for (title in listOf("Darstellung", "Wischgesten", "Lesen", "Schreiben", "Benachrichtigungen", "Offline und Speicher", "App-Sperre", "Öffnet im Browser", "Der Browser hat eine eigene Anmeldung.", "Abmelden und alles vom Handy löschen")) {
            assertTrue(title, isShown(title))
        }
        assertTrue(isShown("Wie Android"))
        awaitText("0 % der Mails auf dem Handy")
    }

    @Test
    fun `Das Farbschema gilt sofort und merkt sich Android`() {
        open("Darstellung")
        awaitText("Farbschema")
        picture("darstellung")
        tap("Dunkel")
        assertEquals(ThemeChoice.DARK, app.prefs.theme.value)
        assertEquals(ThemeChoice.DARK, DevicePrefs(app).theme.value)
        assertEquals(UiModeManager.MODE_NIGHT_YES, shadowOf(app.getSystemService(UiModeManager::class.java)).applicationNightMode)
        tap("Wie Android")
        assertEquals(UiModeManager.MODE_NIGHT_AUTO, shadowOf(app.getSystemService(UiModeManager::class.java)).applicationNightMode)
        scrollTap("Helle Mails abdunkeln")
        assertFalse(DevicePrefs(app).darkenMails.value)
        scrollTap("Zähler am App-Symbol")
        assertFalse(app.push.prefs.showCounter.value)
    }

    @Test
    fun `Was für alle Geräte gilt, geht einzeln zum Server und lässt Fremdes stehen`() {
        open("Darstellung")
        awaitText("Unterhaltungen zusammenfassen")
        switch("Unterhaltungen zusammenfassen").assertIsOff()
        scrollTap("Unterhaltungen zusammenfassen")
        // Steht sofort so da, auch wenn der Server noch nicht geantwortet hat.
        switch("Unterhaltungen zusammenfassen").assertIsOn()
        await { changed.toList() == listOf("""{"conversationView":true}""") }
        assertTrue("spaeter" in server.settings)
        repeat(30) { later() }
        switch("Unterhaltungen zusammenfassen").assertIsOn()
        refuses = true
        scrollTap("Tagesüberschriften")
        awaitText("Das hat der Server nicht übernommen")
        await { runCatching { switch("Tagesüberschriften").assertIsOn() }.isSuccess }
    }

    @Test
    fun `Eine Zeit, die die App nicht anbietet, steht trotzdem da`() {
        open("Schreiben")
        awaitText("Senden zurücknehmen")
        assertTrue(isShown("45 s"))
        picture("schreiben-einstellungen")
        tap("20 s")
        await { changed.toList() == listOf("""{"undoSendSeconds":20}""") }
        awaitGone("45 s")
    }

    @Test
    fun `Bilder aus dem Internet wählt ein Dialog, und die Wahl gilt gleich`() {
        open("Lesen")
        awaitText("Textgröße in Mails")
        picture("lesen")
        tap("Sehr groß")
        assertEquals(22, app.prefs.textSize.value)
        awaitText("Bilder aus dem Internet")
        scrollTap("Bilder aus dem Internet")
        awaitText("Der Absender kann daran sehen")
        picture("lesen-bilder")
        tapOnTop("Nie laden")
        await { changed.toList() == listOf("""{"externalImages":"never"}""") }
        tapOnTop("Fertig")
        awaitGone("Der Absender kann daran sehen")
        assertTrue(isShown("Nie"))
    }

    @Test
    fun `Ohne Verbindung bleibt alles, wie es ist`() {
        open("Lesen")
        awaitText("Absender prüfen")
        app.link.offlineSince.let { (it as kotlinx.coroutines.flow.MutableStateFlow<Long?>).value = 1 }
        scrollTap("Absender prüfen")
        awaitText("Dafür brauchst du eine Verbindung")
        switch("Absender prüfen").assertIsOn()
        assertTrue(changed.isEmpty())
    }

    /** Jede Browserzeile führt auf ihre Seite, im Browser des Handys und nicht in der App. */
    @Test
    fun `Die Browserzeilen öffnen ihre Seite`() {
        open()
        val started = shadowOf(app)
        while (started.nextStartedActivity != null) Unit
        for ((title, page) in listOf("Kalender" to "#/all/~calendar", "Kontakte" to "#/all/INBOX?settings=contacts", "Newsletter" to "#/all/INBOX?analytics=subs", "Alle Anhänge" to "#/all/~attachments", "Mailkonten" to "#/all/INBOX?settings=accounts")) {
            scrollTap(title)
            val intent = started.nextStartedActivity
            assertEquals(Intent.ACTION_VIEW, intent.action)
            assertEquals(Uri.parse(app.sessions.session.value!!.server + page), intent.data)
            assertNull(intent.component)
            assertTrue(Intent.CATEGORY_BROWSABLE in intent.categories)
        }
    }

    @Test
    @Config(fontScale = 2f)
    fun `Bei doppelter Schrift stehen die Möglichkeiten untereinander`() {
        open("Darstellung")
        awaitText("Farbschema")
        picture("darstellung-200")
        tap("Hell")
        assertEquals(ThemeChoice.LIGHT, app.prefs.theme.value)
    }

    @Test
    @Config(qualifiers = "de-w411dp-h891dp-night-420dpi")
    fun `Lesen im dunklen Farbschema`() {
        open("Lesen")
        awaitText("Textgröße in Mails")
        picture("lesen-dunkel")
    }
}
