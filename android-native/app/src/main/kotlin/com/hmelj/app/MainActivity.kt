package com.hmelj.app

import android.app.ActivityManager
import android.content.Intent
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.view.View
import android.view.ViewTreeObserver
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.lifecycle.lifecycleScope
import com.hmelj.app.login.SsoRedirectActivity
import com.hmelj.app.push.Notifier
import com.hmelj.app.ui.HmeljApp
import com.hmelj.app.ui.compose.Incoming
import com.hmelj.app.ui.lock.Lockable
import com.hmelj.app.ui.theme.HmeljTheme
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val app get() = application as HmeljApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // In der App-Übersicht steht mit Sperre kein Bild des Inhalts. Bildschirmfotos bleiben möglich.
        lifecycleScope.launch { app.lock.enabled.collect { setRecentsScreenshotEnabled(!it) } }
        if (savedInstanceState == null) {
            // Nur das erste Fenster eines neuen Prozesses weiß, dass kein anderes offen ist. Fenster in der
            // Aufgabe einer fremden App zählt Android hier nicht mit.
            if (!app.windowOpened && getSystemService(ActivityManager::class.java).appTasks.size <= 1) app.prefs.releaseDrafts()
            handle(intent)
        }
        app.windowOpened = true
        // Nur ein echter Start in die Liste zählt, nicht das Zurückkommen in die laufende App und nicht die Anmeldung.
        val started = Process.getStartElapsedRealtime()
        measuring = savedInstanceState == null && app.sessions.session.value != null && !app.lock.locked.value && SystemClock.elapsedRealtime() - started < COLD_START_MS
        holdSplash()
        setContent {
            HmeljTheme {
                Lockable(app.lock, onLocked = { visible = true }) {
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
    }

    override fun onStart() {
        app.lock.returned()
        super.onStart()
        // Sonst wäre vor der Sperrseite kurz zu sehen, was zuletzt offen war. Sie blendet selbst wieder ein.
        if (!app.lock.locked.value) page.visibility = View.VISIBLE
    }

    override fun onStop() {
        // Wer vorher weggeht, hat nicht gewartet.
        measuring = false
        super.onStop()
        if (isChangingConfigurations) return
        if (app.lock.enabled.value && !app.lock.locked.value) page.visibility = View.INVISIBLE
        app.lock.left()
    }

    private val page get() = findViewById<View>(android.R.id.content)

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

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent) {
        if (intent.action == SsoRedirectActivity.ACTION) intent.data?.let(app::finishSso)
        if (fresh(intent)) Incoming.open(app, intent)
        if (fresh(intent)) Notifier.requestOf(intent)?.let(app.push::open)
    }

    /** Aus der App-Übersicht kommt dieselbe Absicht noch einmal, ohne dass jemand etwas angetippt hat. */
    private fun fresh(intent: Intent) = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0

    private companion object {
        const val COLD_START_MS = 5_000L

        /** Länger als jeder gewöhnliche Start. Hängt etwas, soll die App trotzdem zu sehen sein. */
        const val SPLASH_MS = 5_000L
    }
}
