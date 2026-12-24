package com.hmelj.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.JavascriptInterface
import org.json.JSONObject

/**
 * window.AndroidPush: what the page (public/js/notifications.js) may ask of the
 * app's own connection. A separate object next to AndroidApp, so that its presence
 * is what tells the page that this version of the app can do it at all.
 *
 * The page hands the credential in once and cannot read it back.
 */
class PushBridge(private val context: Context) {

    @JavascriptInterface
    fun getState(): String {
        val store = PushStore(context)
        return JSONObject()
            .put("supported", true)
            .put("enabled", store.enabled)
            .put("running", PushConnectionService.running)
            .put("connected", PushConnectionService.connected)
            .put("deviceId", store.deviceId)
            .put("installId", store.installId)
            .put("deviceName", deviceName())
            .put("lastConnectedAt", store.lastConnectedAt)
            .put("lastError", store.lastError)
            .toString()
    }

    /** `{deviceId, token, cursor}` as POST /api/push/devices returned it. The server
     *  it belongs to is not the page's to say: it is the one the user chose. */
    @JavascriptInterface
    fun configure(json: String): Boolean {
        return try {
            val o = JSONObject(json)
            val origin = PushStore(context).chosenOrigin() ?: return false
            PushControl.configure(context, origin, o.getString("deviceId"), o.getString("token"), o.optLong("cursor"))
            true
        } catch (e: org.json.JSONException) { false }
    }

    @JavascriptInterface
    fun stop() = PushControl.stop(context)

    /** Whether this device's Firebase token may be registered in the background. */
    @JavascriptInterface
    fun setFirebaseWanted(wanted: Boolean) { PushStore(context).firebaseWanted = wanted }

    /** Android's page for this app's notifications — the only way back after "Don't allow". */
    @JavascriptInterface
    fun openNotificationSettings() {
        val page = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
        for (i in listOf(page, fallback)) {
            try { context.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (e: Exception) { /* the next one */ }
        }
    }

    private fun deviceName(): String {
        val maker = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
        return if (Build.MODEL.startsWith(maker, ignoreCase = true)) Build.MODEL else "$maker ${Build.MODEL}"
    }
}
