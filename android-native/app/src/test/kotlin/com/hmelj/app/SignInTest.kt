package com.hmelj.app

import android.app.Activity
import android.content.Context
import android.net.Uri
import androidx.core.net.toUri
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.net.EventReader
import com.hmelj.app.login.CodeAttempt
import com.hmelj.app.login.SignIn
import com.hmelj.app.login.SignInError
import com.hmelj.app.login.SignInResult
import com.hmelj.app.login.SsoLogin
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Headers.Companion.headersOf
import okhttp3.HttpUrl.Companion.toHttpUrl
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class SignInTest {
    private val web = MockWebServer()
    private val signIn = SignIn()

    @Before
    fun setUp() = web.start()

    @After
    fun tearDown() = web.close()

    private fun answer(code: Int, body: String, vararg headers: String) = web.enqueue(MockResponse(code, headersOf(*headers), body))

    private val loggedIn = """{"loggedIn":true,"username":"demo"}"""

    @Test
    fun `Adressen, wie Leute sie tippen`() {
        fun all(input: String) = SignIn.candidates(input).map { it.toString() }
        assertEquals(listOf("https://mail.example/", "http://mail.example/"), all(" mail.example "))
        assertEquals(listOf("http://10.0.0.5:20023/"), all("http://10.0.0.5:20023"))
        assertEquals(listOf("https://mail.example/post/"), all("https://mail.example/post/?a=1#x"))
        assertTrue(all("").isEmpty() && all("zwei Wörter").isEmpty())
    }

    @Test
    fun `Ohne Verschlüsselung nur mit Zustimmung, und nie als Rückfall`() = runBlocking {
        answer(200, loggedIn)
        val address = "127.0.0.1:${web.port}"
        val found = signIn.find(address)!!
        assertTrue(found.unencrypted)
        // Bei diesem Server ging es schon einmal mit https.
        answer(200, loggedIn)
        assertNull(signIn.find(address, known = "https://127.0.0.1/".toHttpUrl()))
    }

    @Test
    fun `Der Code gilt auch, wenn Android die App dazwischen beendet`() = runBlocking {
        answer(200, """{"totpRequired":true,"ticket":"eins"}""", "Set-Cookie", "zwischen=1; Path=/")
        val saved = (signIn.withPassword(web.url("/"), "demo", "geheim") as SignInResult.CodeNeeded).attempt.saved()
        assertFalse(saved.any { "geheim" in it })
        answer(200, """{"ok":true}""", "Set-Cookie", "hmelj_session=abc; Path=/; HttpOnly")
        answer(200, loggedIn)
        assertEquals("demo", (signIn.withCode(CodeAttempt.restored(saved)!!, "123456").first as SignInResult.Done).session.username)
        web.takeRequest()
        val request = web.takeRequest()
        assertTrue("\"eins\"" in request.body!!.utf8())
        assertEquals("zwischen=1", request.headers["Cookie"])
        // Ohne Passwort gibt es nach einem falschen Code keinen zweiten Versuch.
        answer(401, """{"error":"x"}""")
        assertEquals(SignInResult.Failed(SignInError.START_OVER), signIn.withCode(CodeAttempt.restored(saved)!!, "000000").first)
        assertNull(CodeAttempt.restored(listOf("x")))
    }

    @Test
    fun `Passwort und zweiter Faktor, ein falscher Code kostet nur den Code`() = runBlocking {
        answer(200, """{"totpRequired":true,"ticket":"eins"}""")
        val needed = signIn.withPassword(web.url("/"), "demo", "geheim") as SignInResult.CodeNeeded
        // Der Server verbraucht das Ticket, das nächste gibt es nur mit dem Passwort.
        answer(401, """{"error":"x"}""")
        answer(200, """{"totpRequired":true,"ticket":"zwei"}""")
        val (wrong, next) = signIn.withCode(needed.attempt, "000000")
        assertEquals(SignInError.WRONG_CODE, (wrong as SignInResult.Failed).reason)
        answer(200, """{"ok":true}""", "Set-Cookie", "hmelj_session=abc; Path=/; HttpOnly")
        answer(200, loggedIn)
        val (done, _) = signIn.withCode(next, "123456")
        val session = (done as SignInResult.Done).session
        assertEquals("demo", session.username)
        assertTrue(session.cookies.single().startsWith("hmelj_session=abc"))
        val bodies = List(5) { web.takeRequest() }.map { it.body?.utf8().orEmpty() }
        assertTrue("eins" in bodies[1] && "zwei" in bodies[3])
        // Sonst endet die Sitzung nach wenigen Tagen statt nach 90.
        for (body in bodies.take(4)) assertTrue(body, "\"remember\":true" in body)
    }

    @Test
    fun `Fehler werden unterschieden`() = runBlocking {
        suspend fun reason() = (signIn.withPassword(web.url("/"), "demo", "x") as SignInResult.Failed).reason
        answer(401, "{}")
        assertEquals(SignInError.WRONG_PASSWORD, reason())
        answer(429, """{"error":"x"}""")
        assertEquals(SignInError.LOCKED, reason())
        answer(502, "<html>")
        assertEquals(SignInError.OFFLINE, reason())
        answer(200, "<html>Router</html>")
        assertNull(signIn.find(web.url("/").toString()))
    }

    private val now = 1_000_000L
    private var later = 0L
    private val sso = SsoLogin(ApplicationProvider.getApplicationContext<Context>()) { now + later }

    /** Beginnt eine Anmeldung und liefert, was der Browser geöffnet hat. */
    private fun start(): Uri {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        assertTrue(sso.start(activity, "https://mail.example/post/".toHttpUrl()))
        return shadowOf(activity).nextStartedActivity.data!!
    }

    private fun back(query: String) = sso.answer("com.hmelj.app.debug://auth?$query".toUri())

    @Test
    fun `SSO nimmt nur die eigene Antwort, und nur einmal`() {
        val opened = start()
        assertEquals("/post/auth/oidc/start", opened.path)
        val state = opened.getQueryParameter("state")!!
        assertEquals(SsoLogin.Answer.Failed(SignInError.SSO_NOT_STARTED), back("code=c&state=fremd"))
        val code = back("code=c&state=$state") as SsoLogin.Answer.Code
        assertEquals("c", code.code)
        assertEquals("https://mail.example/post/", code.base.toString())
        assertEquals(opened.getQueryParameter("challenge"), SsoLogin.challenge(code.verifier))
        assertEquals(SsoLogin.Answer.Failed(SignInError.SSO_NOT_STARTED), back("code=c&state=$state"))
    }

    @Test
    fun `SSO abgebrochen, abgelehnt und verjährt`() {
        assertEquals(SsoLogin.Answer.Cancelled, back("error=cancelled&state=${start().getQueryParameter("state")}"))
        assertEquals(SsoLogin.Answer.Failed(SignInError.SSO_UNAVAILABLE), back("error=unavailable&state=${start().getQueryParameter("state")}"))
        val state = start().getQueryParameter("state")
        later = 13 * 60_000L
        assertEquals(SsoLogin.Answer.Failed(SignInError.SSO_NOT_STARTED), back("code=c&state=$state"))
    }

    @Test
    fun `Ereignisse der laufenden Verbindung`() {
        val seen = ArrayList<Pair<String, String>>()
        EventReader(Buffer().writeUtf8(": lebt\n\nevent: changed\r\ndata: {\"a\":1}\r\n\r\nid: 4\ndata: eins\ndata: zwei\n\nevent: changed\ndata: abgeschnitten")).forEach { event, _, data -> seen += event to data }
        assertEquals(listOf("changed" to "{\"a\":1}", "message" to "eins\nzwei"), seen)
    }
}
