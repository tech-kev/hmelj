package com.hmelj.app

import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat

/** Turning the app's own connection on and off, from wherever that happens. */
object PushControl {
    private const val TAG = "HmeljPush"

    /** The page registered this device and hands over what the server gave it. */
    fun configure(context: Context, origin: String, deviceId: String, token: String, cursor: Long) {
        val store = PushStore(context)
        store.configure(origin, deviceId, token, cursor)
        store.firebaseWanted = false
        PushCatchupWorker.schedule(context)
        start(context)
        PushConnectionService.poke("configured") // running already, with the credential of before
    }

    /** Off on this device: the server forgets it, the notification goes. */
    fun stop(context: Context) {
        val store = PushStore(context)
        val origin = store.origin
        val token = store.token
        store.clear()
        if (origin != null && token != null) PushInbox.revoke(origin, token)
        end(context)
    }

    /** The server does not know `token` any more (removed in the settings, login
     *  gone). If another one has been set in the meantime, that is none of its business. */
    fun revoked(context: Context, token: String) {
        val store = PushStore(context)
        if (store.token != token) return
        Log.i(TAG, "The server no longer knows this device")
        store.clear("revoked")
        end(context)
    }

    private fun end(context: Context) {
        PushCatchupWorker.cancel(context)
        context.stopService(Intent(context, PushConnectionService::class.java))
    }

    /**
     * Starts the service, if it should run. False when Android does not allow that
     * right now: from the background it needs a reason (reboot, update, no battery
     * restriction for the app). PushCatchupWorker fetches mail in the meantime and
     * tries again, and opening the app always works.
     */
    fun start(context: Context): Boolean {
        if (!PushStore(context).enabled) return false
        return try {
            ContextCompat.startForegroundService(context, Intent(context, PushConnectionService::class.java))
            true
        } catch (e: Exception) { // ForegroundServiceStartNotAllowedException, API 31
            Log.i(TAG, "Not allowed to start the connection now: ${e.message}")
            false
        }
    }

    /** The app came to the front. */
    fun onForeground(context: Context) {
        if (!PushStore(context).enabled) return
        PushCatchupWorker.schedule(context)
        if (!PushConnectionService.running) start(context) else PushConnectionService.poke("foreground", onlyIfDown = true)
    }

    /** Another server was chosen: the registration belongs to the old one. */
    fun onServerChosen(context: Context, url: String) {
        val origin = PushStore(context).origin ?: return
        if (origin != PushStore.originOf(url)) stop(context)
    }
}
