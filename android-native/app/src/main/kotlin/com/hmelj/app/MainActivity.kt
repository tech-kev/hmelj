package com.hmelj.app

import android.content.Intent
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.view.View
import android.view.ViewTreeObserver
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.hmelj.app.login.SsoRedirectActivity
import com.hmelj.app.push.Notifier
import com.hmelj.app.ui.HmeljApp
import com.hmelj.app.ui.theme.HmeljTheme

class MainActivity : ComponentActivity() {
    private val app get() = application as HmeljApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) handle(intent)
        // Nur ein echter Start in die Liste zählt, nicht das Zurückkommen in die laufende App und nicht die Anmeldung.
        val started = Process.getStartElapsedRealtime()
        measuring = savedInstanceState == null && app.sessions.session.value != null && SystemClock.elapsedRealtime() - started < COLD_START_MS
        holdSplash()
        fadeSplash()
        setContent {
            HmeljTheme {
                HmeljApp(
                    onVisible = { list ->
                        visible = true
                        if (list) reportFullyDrawn()
                        // Einmal je Prozess: Auch wer aus einer Mail zurückkommt, sieht die Liste neu.
                        if (list && measuring) app.prefs.addStartTime((SystemClock.elapsedRealtime() - started).toInt())
                        measuring = false
                    },
                )
            }
        }
    }

    override fun onStop() {
        // Wer vorher weggeht, hat nicht gewartet.
        measuring = false
        super.onStop()
    }

    private var measuring = false
    private var visible = false

    /** Das Startbild bleibt stehen, bis es etwas zu sehen gibt. Sonst läge dazwischen eine leere Fläche. */
    private fun holdSplash() {
        val content = findViewById<View>(android.R.id.content)
        val until = SystemClock.uptimeMillis() + SPLASH_MS
        content.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                val done = visible || SystemClock.uptimeMillis() > until
                if (done) content.viewTreeObserver.removeOnPreDrawListener(this)
                return done
            }
        })
    }

    /**
     * Android selbst blendet das Startbild aus, sobald die Seite gezeichnet sein soll. Braucht
     * das erste Bild länger, läge dazwischen eine schwarze Fläche. Deshalb geht es hier erst,
     * wenn darunter wirklich ein fertiges Bild steht.
     */
    private fun fadeSplash() = splashScreen.setOnExitAnimationListener { splash ->
        val decor = window.decorView
        decor.viewTreeObserver.registerFrameCommitCallback { decor.post { splash.animate().alpha(0f).setDuration(SPLASH_FADE_MS).withEndAction(splash::remove).start() } }
        decor.invalidate()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent) {
        if (intent.action == SsoRedirectActivity.ACTION) intent.data?.let(app::finishSso)
        // Aus der App-Übersicht kommt dieselbe Absicht noch einmal, ohne dass jemand etwas angetippt hat.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) Notifier.requestOf(intent)?.let(app.push::open)
    }

    private companion object {
        const val COLD_START_MS = 5_000L

        /** Länger als jeder gewöhnliche Start. Hängt etwas, soll die App trotzdem zu sehen sein. */
        const val SPLASH_MS = 5_000L
        const val SPLASH_FADE_MS = 150L
    }
}
