package com.hmelj.app

import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.session.Session
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Was nach dem Update über die frühere App zu sehen ist (A06). */
class MovedInTest : ScreenFixture() {
    private var loggedIn = true

    override fun fill() {
        server.folder("INBOX")
        server.put(FakeServer.Row("INBOX", 1, "m1", "Reise nach Trient", date = System.currentTimeMillis() - 3_600_000))
        server.extra = { request ->
            if (request.url.encodedPath != "/api/session") null
            else FakeServer.json(ServerJson.parseToJsonElement(if (loggedIn) """{"loggedIn":true,"username":"kevin"}""" else """{"loggedIn":false}"""))
        }
    }

    private fun movedIn(cookies: List<String>) =
        app.sessions.save(Session(app.sessions.session.value!!.server, "", cookies, "i1", expired = cookies.isEmpty()))

    @Test
    fun `Mit Sitzung geht es gleich weiter, und der Name kommt vom Server`() {
        movedIn(listOf("hmelj_session=x; Path=/"))
        launch()
        awaitText("Reise nach Trient")
        runBlocking { app.learnUser() }
        assertEquals("kevin", app.sessions.session.value!!.username)
        assertFalse(app.sessions.session.value!!.expired)
        assertTrue(isShown("Reise nach Trient"))
    }

    @Test
    fun `Gilt sie nicht mehr, kommt die Anmeldung mit der Adresse von früher`() {
        loggedIn = false
        movedIn(listOf("hmelj_session=x; Path=/"))
        runBlocking { app.learnUser() }
        launch()
        awaitText("Deine Mails kommen direkt von dort auf das Handy.")
        awaitText(app.sessions.session.value!!.server.trimEnd('/'))
        picture("umstieg-anmeldung")
        assertEquals("i1", app.sessions.session.value!!.installId)
    }

    @Test
    fun `Ganz ohne Sitzung kommt ebenfalls die Anmeldung`() {
        movedIn(emptyList())
        launch()
        awaitText("Deine Mails kommen direkt von dort auf das Handy.")
        awaitText(app.sessions.session.value!!.server.trimEnd('/'))
    }
}
