package com.hmelj.app

import android.content.Context
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Receives real push notifications via Firebase Cloud Messaging — including while this
 * app's process was previously fully killed (that's the whole point: Android WebView
 * cannot do this itself, see TEMPLATE_README.md "Real push notifications (FCM)").
 *
 * No-ops entirely unless app/google-services.json is present for this build (see that
 * file's accompanying .example.txt) — without it, FCM never registers this device, so
 * these callbacks simply never fire; nothing here needs its own BuildConfig.PUSH_ENABLED
 * guard for that reason.
 */
class HmeljFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        getSharedPreferences("codexa_prefs", Context.MODE_PRIVATE)
            .edit().putString("fcm_token", token).apply()

        // Upload it ourselves, with retries, from a background worker.
        //
        // THIS is the fix for "push worked for a while and then stopped
        // forever". FCM rotates a device's token on its own (reinstall,
        // app-data clear, periodic refresh). The only path this token had to
        // the server was notifyPushTokenRefreshed() below — which reaches a
        // MainActivity that is only non-null between onResume and onPause. A
        // rotation while the app was closed (i.e. almost always) was simply
        // dropped. The server then kept pushing to the old token, FCM answered
        // "registration-token-not-registered", the server pruned it as dead,
        // and this device never received another notification — with the
        // Settings checkbox still showing notifications as on.
        PushTokenWorker.enqueue(applicationContext, token)

        // Best-effort, additionally: if a page is open right now, let it know
        // immediately (see MainActivity.deliverPushTokenToJs).
        MainActivity.notifyPushTokenRefreshed(token)
    }

    /**
     * FCM dropped messages for this device (too many queued while offline, or they
     * outlived their TTL). We don't know what was missed, so re-sync the one piece of
     * state that must not be left wrong: the unread badge.
     */
    override fun onDeletedMessages() {
        super.onDeletedMessages()
        PushTokenWorker.enqueueBadgeRefresh(applicationContext)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)

        // Hmelj's server sends a data-only FCM message (deliberately no top-level
        // `notification` block) with the whole notification described as ONE JSON string
        // in data["payload"], the shape PushRenderer.show() takes. A flat
        // {notification:{title,body}} or data["title"]/data["body"] is the fallback
        // for any other/simpler sender.
        val payload = message.data["payload"]?.let { raw ->
            try { org.json.JSONObject(raw) } catch (e: Exception) { null }
        }
        PushRenderer.show(
            this,
            payload,
            message.notification?.title ?: message.data["title"],
            message.notification?.body ?: message.data["body"],
        )
    }
}
