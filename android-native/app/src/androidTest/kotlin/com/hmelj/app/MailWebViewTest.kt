package com.hmelj.app

import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hmelj.app.beispiel.EditorProbeActivity
import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.ui.mail.MailStyle
import com.hmelj.app.ui.mail.MailWebView
import com.hmelj.app.ui.mail.RemoteImages
import java.util.concurrent.TimeUnit
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Zählt, was eine bösartige Mail wirklich ins Netz schickt. */
@RunWith(AndroidJUnit4::class)
class MailWebViewTest {
    private val server = MockWebServer()
    private lateinit var scenario: ActivityScenario<EditorProbeActivity>
    private val base get() = "http://127.0.0.1:${server.port}"

    @Before
    fun setUp() {
        server.start()
        repeat(500) { server.enqueue(MockResponse.Builder().code(404).build()) }
        scenario = ActivityScenario.launch(EditorProbeActivity::class.java)
    }

    @After
    fun tearDown() {
        scenario.close()
        server.close()
    }

    /** Alles, womit eine Mail etwas ausführen oder nachladen könnte. */
    private fun attack() = """
        <html><head><link rel="stylesheet" href="$base/css"><style>@import "$base/import"; @font-face{font-family:x;src:url($base/font)} p{font-family:x;background:url($base/background)}</style>
        <meta http-equiv="refresh" content="0;url=$base/refresh"></head>
        <body onload="new Image().src='$base/js-onload'"><script>new Image().src='$base/js-script'</script><p>Text</p>
        <img src="x:" onerror="new Image().src='$base/js-onerror'"><img src="$base/image" srcset="$base/srcset 2x">
        <svg onload="new Image().src='$base/js-svg'"><image href="$base/svg-image"/></svg>
        <iframe src="$base/iframe"></iframe><iframe srcdoc="<script>new Image().src='$base/js-srcdoc'</script>"></iframe>
        <object data="$base/object"></object><embed src="$base/embed"><video src="$base/video" poster="$base/poster" autoplay></video><audio src="$base/audio" autoplay></audio>
        <input type="image" src="$base/input"><table background="$base/table"><tr><td>x</td></tr></table></body></html>
    """.trimIndent()

    private fun requests(prepare: (MailWebView) -> Unit = {}, load: (MailWebView) -> Unit): Set<String> {
        scenario.onActivity { activity ->
            val view = MailWebView(activity, onLink = {}, inlineImage = { null }, remoteImage = RemoteImages(activity.cacheDir.resolve("probe").apply { deleteRecursively() })::open, onGone = {})
            prepare(view)
            activity.setContentView(view)
            load(view)
        }
        val paths = mutableSetOf<String>()
        while (true) {
            val request = server.takeRequest(4, TimeUnit.SECONDS) ?: break
            paths += request.url.encodedPath.removePrefix("/")
            // Weder welche App noch wer: Der Absender soll nur sehen, dass das Bild geladen wurde.
            for (header in listOf("X-Requested-With", "Cookie", "Referer")) assertEquals(header, null, request.headers[header])
        }
        return paths
    }

    private val style = MailStyle("#111", "#555", "#00f", "#ccc")

    @Test
    fun ohneErlaubnisGehtNichtsInsNetz() {
        assertEquals(emptySet<String>(), requests { it.show(attack(), style, ImagePermission.NONE) })
    }

    @Test
    fun mitErlaubnisNurBilder() {
        val seen = requests { it.show(attack(), style, ImagePermission.ALL) }
        assertEquals(emptySet<String>(), seen - IMAGES)
        assertEquals(true, "image" in seen || "srcset" in seen)
    }

    /** Ohne Reinigung und ohne Regel im Kopf: Die Webansicht allein muss halten. */
    @Test
    fun webansichtAlleinHaeltOhneErlaubnis() {
        assertEquals(emptySet<String>(), requests { it.showDocument(attack(), ImagePermission.NONE) })
    }

    @Test
    fun webansichtAlleinFuehrtNieSkripteAus() {
        val seen = requests { it.showDocument(attack(), ImagePermission.ALL) }
        assertEquals(emptySet<String>(), seen.filter { it.startsWith("js-") }.toSet())
        assertEquals(emptySet<String>(), seen - IMAGES)
    }

    /** Gegenprobe: Mit eingeschaltetem JavaScript schlägt der Angriff an, der Test misst also wirklich etwas. */
    @Test
    fun gegenprobeMitJavaScript() {
        val seen = requests({ it.settings.javaScriptEnabled = true }) { it.showDocument(attack(), ImagePermission.ALL) }
        assertEquals(setOf("js-onload", "js-script", "js-onerror", "js-svg"), seen.filter { it.startsWith("js-") && it != "js-srcdoc" }.toSet())
    }

    /**
     * Die Angriffe aus test/mail-css-test.mjs, je zweimal: wie der Server sie für die App bereinigt, und
     * ungefiltert, als hätte er nichts bemerkt. Neu erzeugen, wenn dort welche dazukommen.
     */
    private fun attacks(): List<Pair<String, String>> {
        val text = InstrumentationRegistry.getInstrumentation().context.assets.open("angriffe.json").bufferedReader().readText()
        val all = JSONArray(text)
        return List(all.length()) { it }.flatMap { i ->
            val one = all.getJSONObject(i)
            listOf("neutral", "html").map { kind ->
                // Je Mail eine eigene Adresse, sonst käme das Bild aus dem Zwischenspeicher. Und Elemente, auf die die Regeln im CSS passen.
                val target = "$base/$i-$kind"
                val html = one.getString(kind).replace(Regex("https?://spion\\.example"), target).replace("//spion.example", target.removePrefix("http:"))
                "${one.getString("name")} ($kind)" to "$html<a>a</a> <b>b</b> <i>i</i> <x>x</x>"
            }
        }
    }

    /** Zeigt jeden Angriff einzeln und nennt die, bei denen etwas ins Netz ging. */
    private fun leaking(images: ImagePermission, raw: Boolean): List<String> {
        var view: MailWebView? = null
        scenario.onActivity { activity ->
            view = MailWebView(activity, onLink = {}, inlineImage = { null }, remoteImage = RemoteImages(activity.cacheDir.resolve("probe").apply { deleteRecursively() })::open, onGone = {})
            activity.setContentView(view)
        }
        return attacks().filter { (_, html) ->
            val before = server.requestCount
            scenario.onActivity { if (raw) view!!.showDocument(html, images) else view!!.show(html, style, images) }
            Thread.sleep(400)
            server.requestCount > before
        }.map { it.first }
    }

    @Test
    fun bekannteAngriffeLadenOhneErlaubnisNichts() = assertEquals(emptyList<String>(), leaking(ImagePermission.NONE, raw = false))

    @Test
    fun bekannteAngriffeLadenAuchUngefiltertNichts() = assertEquals(emptyList<String>(), leaking(ImagePermission.NONE, raw = true))

    /** Gegenprobe: Mit Erlaubnis laden viele davon wirklich, die Zählung greift also. */
    @Test
    fun gegenprobeMitErlaubnis() {
        val seen = leaking(ImagePermission.ALL, raw = true)
        assertTrue("$seen", seen.size > 10)
    }

    private companion object {
        val IMAGES = setOf("image", "srcset", "svg-image", "background", "table", "input", "poster")
    }
}
