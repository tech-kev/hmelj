package com.hmelj.app

import android.content.Intent
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.hmelj.app.login.SsoRedirectActivity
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
        val cold = savedInstanceState == null && app.sessions.session.value != null && SystemClock.elapsedRealtime() - started < COLD_START_MS
        setContent {
            HmeljTheme {
                HmeljApp(
                    onListVisible = {
                        reportFullyDrawn()
                        if (cold) app.prefs.addStartTime((SystemClock.elapsedRealtime() - started).toInt())
                    },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent) {
        if (intent.action == SsoRedirectActivity.ACTION) intent.data?.let(app::finishSso)
    }

    private companion object {
        const val COLD_START_MS = 5_000L
    }
}
