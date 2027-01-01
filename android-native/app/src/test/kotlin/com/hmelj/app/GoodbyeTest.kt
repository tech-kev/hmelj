package com.hmelj.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.session.Goodbye
import com.hmelj.app.data.session.Session
import java.io.File
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class GoodbyeTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val file = File(context.noBackupFilesDir, "abschied")

    @Test
    fun `Wer ohne Netz geht, ist am Server abgemeldet, sobald er wieder da ist`() = runBlocking {
        MockWebServer().use { web ->
            web.start()
            Goodbye.prepare(context, Session("${web.url("/post/")}", "demo", listOf("hmelj_session=abc"), deviceToken = "geraet"))
            // Nur der Schlüssel des Geräts, nicht die Sitzung.
            assertFalse("abc" in file.readText())
            web.enqueue(MockResponse.Builder().code(502).build())
            assertFalse(Goodbye.send(context))
            assertTrue(file.exists())
            web.enqueue(MockResponse.Builder().code(200).body("{}").build())
            assertTrue(Goodbye.send(context))
            assertFalse(file.exists())
            web.takeRequest()
            val request = web.takeRequest()
            assertEquals("DELETE /post/api/device Bearer geraet", "${request.method} ${request.url.encodedPath} ${request.headers["Authorization"]}")
            // Danach gibt es nichts mehr zu tun.
            assertTrue(Goodbye.send(context))
            assertEquals(2, web.requestCount)
        }
    }

    @Test
    fun `Ein schon vergessenes Gerät wird nicht ewig versucht`() = runBlocking {
        MockWebServer().use { web ->
            web.start()
            Goodbye.prepare(context, Session("${web.url("/")}", "demo", emptyList(), deviceToken = "geraet"))
            web.enqueue(MockResponse.Builder().code(401).body("{}").build())
            assertTrue(Goodbye.send(context))
            assertFalse(file.exists())
        }
    }
}
