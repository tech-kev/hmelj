package com.hmelj.app

import android.content.Context
import android.net.ConnectivityManager
import androidx.test.core.app.ApplicationProvider
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.mail.MailRepository
import com.hmelj.app.data.storage.FileStore
import com.hmelj.app.data.session.ServerLink
import com.hmelj.app.data.session.Session
import com.hmelj.app.data.session.SessionStore
import com.hmelj.app.sync.ContentLoader
import com.hmelj.app.sync.DeviceEvents
import com.hmelj.app.sync.LiveConnection
import com.hmelj.app.sync.LiveReason
import com.hmelj.app.sync.MailSync
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import org.junit.After
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class LiveConnectionTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val db = HmeljDatabase.inMemory(context)
    private val asked = Collections.synchronizedList(ArrayList<String>())
    private val connecting = CountDownLatch(1)
    private val web = MockWebServer().apply {
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.url.encodedPath
                asked += path
                if (path == "/api/device/stream") {
                    connecting.countDown()
                    Thread.sleep(1_500)
                }
                return MockResponse(code = 503)
            }
        }
    }

    private object Silent : DeviceEvents {
        override val since: Long? = null
        override fun stayAwake() = Unit
        override fun mayRest() = Unit
        override suspend fun handle(event: String, id: Long, data: JsonObject) = Unit
    }

    @After
    fun close() {
        web.close()
        db.close()
    }

    @Test
    fun `Wer die App öffnet, während die Verbindung für Benachrichtigungen erst entsteht, bekommt auch Konten und Einstellungen`() = runBlocking {
        web.start()
        val sessions = SessionStore(context).apply { save(Session("${web.url("/")}", "demo", listOf("hmelj_session=abc"), deviceToken = "geraet")) }
        val link = ServerLink(sessions)
        val content = ContentLoader(db, MailRepository(db), FileStore(context), link::client, { true }, { false })
        val live = LiveConnection(db, sessions, link, MailSync(db, link::client), content, context.getSystemService(ConnectivityManager::class.java), "Test", "test", Silent)
        val running = launch(Dispatchers.Default) { live.run() }
        live.hold(LiveReason.NOTIFICATIONS)
        assertTrue(connecting.await(10, TimeUnit.SECONDS))
        live.hold(LiveReason.VISIBLE)
        // Noch bevor der Server auf den ersten Versuch geantwortet hat.
        assertNotNull(withTimeoutOrNull(1_000) { while ("/api/accounts" !in asked) delay(20) })
        running.cancel()
    }
}
