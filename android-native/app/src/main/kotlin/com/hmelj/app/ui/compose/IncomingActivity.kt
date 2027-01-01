package com.hmelj.app.ui.compose

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.MainActivity

/**
 * Nimmt Geteiltes und `mailto:` an und gibt es an das eine Fenster der App weiter. Andere Apps
 * starten das Ziel sonst in ihrer eigenen Aufgabe: Dann liefe hmelj zweimal, und beide könnten
 * denselben Entwurf bearbeiten.
 */
class IncomingActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val own = Intent(intent).setClass(this, MainActivity::class.java)
            .setFlags(ONE_WINDOW or (intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION))
        try {
            startActivity(own)
        } catch (_: SecurityException) {
            // Die andere App hat für ihre Datei kein Leserecht mitgegeben. Der Text kommt trotzdem an.
            own.removeExtra(Intent.EXTRA_STREAM)
            own.clipData = null
            startActivity(own.setFlags(ONE_WINDOW))
            (application as HmeljApplication).messages.say("Die Datei lässt sich nicht lesen")
        }
        finish()
    }

    private companion object {
        const val ONE_WINDOW = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
    }
}
