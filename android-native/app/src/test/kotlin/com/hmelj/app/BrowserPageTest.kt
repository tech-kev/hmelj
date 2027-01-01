package com.hmelj.app

import com.hmelj.app.ui.BrowserPage
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Jede Adresse, die die App im Browser öffnet, muss die Weboberfläche kennen (A05). Gelesen wird ihr eigener Code. */
class BrowserPageTest {
    private val web = generateSequence(File("").absoluteFile) { it.parentFile }.map { File(it, "public/js") }.first { it.isDirectory }
    private val views = Regex("const FIXED = \\{(.*?)};", RegexOption.DOT_MATCHES_ALL).find(File(web, "viewUrl.js").readText())!!.groupValues[1].let { Regex("(\\w+): '").findAll(it).map { m -> m.groupValues[1] }.toSet() }
    private val settings = File(web, "settings.js").readText()
    private val analytics = File(web, "analytics.js").readText()

    @Test
    fun `Jede Seite gibt es in der Weboberfläche`() {
        val server = "https://post.example/mail/"
        for (page in BrowserPage.entries) {
            val address = page.address(server)
            assertTrue(address, address.startsWith(server))
            if (page == BrowserPage.START) continue
            val parts = ADDRESS.find(address.removePrefix(server)) ?: error("Keine Adresse der Weboberfläche: $address")
            val (view, kind, name) = parts.destructured
            if (view.startsWith("~")) assertTrue(address, view.drop(1) in views) else assertEquals("INBOX", view)
            when (kind) {
                "settings" -> assertTrue("Einstellungsseite $name", "id: '$name'" in settings)
                "analytics" -> assertTrue("Auswertung $name", Regex("['\"]$name['\"]").containsMatchIn(analytics))
            }
        }
        assertEquals("Keine Seite doppelt", BrowserPage.entries.size, BrowserPage.entries.map { it.address(server) }.toSet().size)
    }

    private companion object {
        val ADDRESS = Regex("^#/all/([^?]+)(?:\\?(settings|analytics)=([a-z]{1,30}))?$")
    }
}
