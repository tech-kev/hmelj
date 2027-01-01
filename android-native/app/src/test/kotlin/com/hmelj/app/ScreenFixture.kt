package com.hmelj.app

import android.content.Intent
import android.graphics.Bitmap
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.AndroidUiDispatcher
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.WorkManager
import com.hmelj.app.data.session.Session
import com.hmelj.app.sync.SyncOutcome
import com.hmelj.app.ui.editor.RichEditText
import java.io.File
import java.time.Duration
import kotlin.coroutines.ContinuationInterceptor
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Die ganze App mit ihrer echten Oberfläche, gegen den nachgestellten Server. Bilder landen unter build/ansichten. */
@RunWith(RobolectricTestRunner::class)
@Config(application = HmeljApplication::class, qualifiers = "de-w411dp-h891dp-420dpi", shadows = [PlainWebSettings::class], instrumentedPackages = ["androidx.webkit"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
abstract class ScreenFixture {
    @get:Rule
    val compose = createEmptyComposeRule()

    protected val app: HmeljApplication get() = ApplicationProvider.getApplicationContext()
    protected val server = FakeServer()
    protected var scenario: ActivityScenario<MainActivity>? = null

    /** Was der Server schon hat, bevor die App ihn kennt. */
    protected abstract fun fill()

    @Before
    fun setUp() = runBlocking {
        unblockFrames()
        if (!WorkManager.isInitialized()) WorkManager.initialize(app, Configuration.Builder().build())
        fill()
        server.web.start()
        app.sessions.save(Session(server.web.url("/").toString(), "kevin", emptyList()))
        assertEquals(SyncOutcome.DONE, app.sync.syncAll())
    }

    @After
    fun tearDown() {
        scenario?.close()
        app.database.close()
        server.web.close()
    }

    /**
     * Compose merkt sich für den ganzen Testlauf, dass es schon ein Bild bestellt hat. Robolectric wirft die
     * Bestellung zwischen zwei Tests weg, danach käme keine Liste mehr an. Deshalb hier wieder auf Anfang.
     */
    private fun unblockFrames() {
        val dispatcher = AndroidUiDispatcher.Main[ContinuationInterceptor]!!
        for (name in listOf("scheduledTrampolineDispatch", "scheduledFrameDispatch")) {
            AndroidUiDispatcher::class.java.getDeclaredField(name).apply { isAccessible = true }.setBoolean(dispatcher, false)
        }
    }

    protected fun launch(intent: Intent = Intent(app, MainActivity::class.java)) {
        scenario = ActivityScenario.launch(intent.setClass(app, MainActivity::class.java))
    }

    /** Die Uhr von Android steht in diesen Tests, bis jemand sie weiterdreht. */
    protected fun later() = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))

    private fun shows(text: String) = hasText(text, substring = true) or hasContentDescription(text, substring = true)
    protected fun isShown(text: String): Boolean = compose.onAllNodes(shows(text)).fetchSemanticsNodes().isNotEmpty()
    protected fun await(what: () -> Boolean) = try {
        compose.waitUntil(WAIT) { later(); what() }
    } catch (error: ComposeTimeoutException) {
        // Was stattdessen zu sehen war, sagt mehr als der Stapel.
        runCatching { picture("fehler-${javaClass.simpleName}-${error.stackTrace.firstOrNull { it.fileName == "${javaClass.simpleName}.kt" }?.lineNumber}") }
        throw error
    }
    protected fun awaitText(text: String) = await { isShown(text) }
    protected fun awaitGone(text: String) = await { !isShown(text) }

    /** Das Erste, das so heißt oder so vorgelesen wird. */
    protected fun node(text: String): SemanticsNodeInteraction = compose.onAllNodes(hasText(text) or hasContentDescription(text)).onFirst()

    protected fun tap(text: String) {
        await { compose.onAllNodes(hasText(text) or hasContentDescription(text)).fetchSemanticsNodes().isNotEmpty() }
        node(text).performClick()
        later()
    }

    /** Im obersten Fenster: dem Dialog, Menü oder Blatt. */
    protected fun tapOnTop(text: String) {
        compose.onAllNodes(hasText(text) or hasContentDescription(text)).onLast().performClick()
        later()
    }

    /** Der eigene Text beim Schreiben ist ein natives Feld, von dem Compose nichts weiß. */
    private fun find(view: View): RichEditText? = view as? RichEditText ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
    protected fun <T> editor(act: (RichEditText) -> T): T? {
        var out: T? = null
        scenario!!.onActivity { activity -> out = find(activity.window.decorView)?.let(act) }
        return out
    }

    protected fun awaitBody(text: String) = await { editor { it.text.toString() }.orEmpty().contains(text) }

    protected fun picture(name: String) {
        later()
        val roots = compose.onAllNodes(isRoot())
        val bitmap = (if (compose.onAllNodes(isDialog()).fetchSemanticsNodes().isNotEmpty()) roots.onLast() else roots.onFirst()).captureToImage().asAndroidBitmap()
        File("build/ansichten").apply { mkdirs() }.resolve("$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    protected companion object {
        const val WAIT = 20_000L
    }
}
