package com.hmelj.app

import android.content.Context
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * What arrived over the app's own connection — live (PushConnectionService) or
 * fetched (PushCatchupWorker). Both can be at it at the same moment; every
 * notification carries a number, and one that is not above the last is known.
 */
object PushInbox {
    private const val TAG = "HmeljPush"
    private val background = Executors.newSingleThreadExecutor()
    private var lastAlert = -ALERT_PAUSE_MS
    private var lastAck = -ACK_PAUSE_MS

    /** Several at once (after a time without network) ring once, not five times. */
    private const val ALERT_PAUSE_MS = 4_000L
    /** "It works", for the device list in the settings. Not for every single mail. */
    private const val ACK_PAUSE_MS = 60_000L

    @Synchronized
    fun notify(context: Context, store: PushStore, seq: Long, payload: JSONObject) {
        if (seq in 1..store.cursor) return
        val now = SystemClock.elapsedRealtime()
        val silent = payload.optBoolean("catchUp") && now - lastAlert < ALERT_PAUSE_MS
        val shown = PushRenderer.show(context, payload, silent = silent)
        if (!silent) lastAlert = now
        store.cursor = seq
        val testId = payload.optString("testId").takeIf { it.isNotEmpty() }
        // Only what is really on the screen is reported as seen: with notifications
        // blocked in Android the test in the settings must not say it worked.
        if (shown && (testId != null || now - lastAck > ACK_PAUSE_MS)) {
            lastAck = now
            ack(store, testId)
        }
    }

    fun badge(context: Context, data: JSONObject) {
        val n = data.optInt("unreadTotal", -1)
        if (n >= 0) MailNotifications.setBadge(context, n)
    }

    /** The answer of PushClient.pull(). */
    fun take(context: Context, store: PushStore, answer: JSONObject) {
        val events = answer.optJSONArray("events")
        for (i in 0 until (events?.length() ?: 0)) {
            val e = events?.optJSONObject(i) ?: continue
            notify(context, store, e.optLong("seq"), e.optJSONObject("payload") ?: continue)
        }
        store.cursor = answer.optLong("cursor")
        badge(context, answer)
    }

    private fun ack(store: PushStore, testId: String?) {
        val origin = store.origin ?: return
        val token = store.token ?: return
        background.execute {
            try { PushClient.ack(origin, token, testId) } catch (e: Exception) { Log.d(TAG, "ack: ${e.message}") }
        }
    }

    /** Fire and forget: the server forgets the device, this phone already has. */
    fun revoke(origin: String, token: String) {
        background.execute {
            try { PushClient.revoke(origin, token) } catch (e: Exception) { Log.d(TAG, "revoke: ${e.message}") }
        }
    }
}
