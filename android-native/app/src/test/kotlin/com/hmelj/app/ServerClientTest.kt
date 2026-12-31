package com.hmelj.app

import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Test

class ServerClientTest {
    private val type = ListSerializer(Int.serializer())

    @Test
    fun `Jede Antwort hat ihre Bedeutung`() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = ServerClient(server.url("/unterpfad/"))
            suspend fun answer(code: Int, body: String = "") = MockResponse.Builder().code(code).body(body).apply {
                if (code == 302) addHeader("Location", "https://post.example/anmelden")
            }.build().let { server.enqueue(it); client.get("api/x", type) }

            assertEquals(ServerResult.Success(listOf(1, 2)), answer(200, "[1,2]"))
            assertEquals("/unterpfad/api/x", server.takeRequest().url.encodedPath)
            assertEquals(ServerResult.SignedOut, answer(401))
            // Die Anmeldeseite eines fremden WLANs macht die Sitzung nicht ungültig.
            assertEquals(ServerResult.Offline, answer(302))
            assertEquals(ServerResult.Offline, answer(502))
            assertEquals(ServerResult.Offline, answer(500, "{\"error\":\"x\"}"))
            assertEquals(ServerResult.Offline, answer(200, "<html>"))
            assertEquals(ServerResult.Offline, answer(404, "<html>"))
            assertEquals(ServerResult.Rejected(404, "account-gone", null), answer(404, "{\"error\":\"x\",\"code\":\"account-gone\"}"))
            assertEquals(ServerResult.Rejected(409, "resync", "expired"), answer(409, "{\"code\":\"resync\",\"reason\":\"expired\"}"))
            assertEquals(ServerResult.Rejected(501, "no-cache", null), answer(501, "{\"code\":\"no-cache\"}"))
        }
    }

    @Test
    fun `Kein Server ist kein Absturz`() = runBlocking {
        val gone = MockWebServer().use { it.start(); it.url("/") }
        assertEquals(ServerResult.Offline, ServerClient(gone).get("api/x", type))
    }
}
