package com.hmelj.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Brings the connection back after a reboot or an update of the app — two of the
 * moments at which Android lets an app start a foreground service from the
 * background — and looks after it every quarter of an hour (ACTION_CHECK).
 */
class PushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, ACTION_CHECK -> Unit
            else -> return
        }
        if (!PushStore(app).enabled) return
        PushConnectionService.scheduleCheck(app)
        PushCatchupWorker.schedule(app)
        if (PushConnectionService.running) PushConnectionService.poke("alarm")
        else if (!PushControl.start(app)) PushCatchupWorker.now(app)
    }

    companion object {
        const val ACTION_CHECK = "com.hmelj.app.PUSH_CHECK"
    }
}
