package com.hmelj.app

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import java.util.UUID

/**
 * What the app's own connection to the server needs to remember: which server,
 * which device it is there, and how far it has been told about new mail.
 *
 * A file of its own (not `codexa_prefs`), because it is left out of Android's
 * backup — see res/xml/backup_rules.xml. The token lets its holder read this
 * login's notifications and nothing else (server/pushDevices.js); it stays in the
 * app's private storage and is never handed to the page or written to a log.
 */
class PushStore(context: Context) {
    private val app = context.applicationContext
    private val prefs: SharedPreferences = app.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    /** The connection is meant to be up. */
    val enabled: Boolean get() = prefs.getBoolean(ENABLED, false) && token != null && origin != null

    val origin: String? get() = prefs.getString(ORIGIN, null)
    val deviceId: String? get() = prefs.getString(DEVICE_ID, null)
    val token: String? get() = prefs.getString(TOKEN, null)

    /** Number of the last notification dealt with (server/pushJournal.js). */
    var cursor: Long
        get() = prefs.getLong(CURSOR, 0L)
        // commit(), not apply(): if the process is killed right after a notification
        // was shown, the next one must not show it again.
        set(v) { if (v > cursor) prefs.edit().putLong(CURSOR, v).commit() }

    var lastError: String?
        get() = prefs.getString(LAST_ERROR, null)
        set(v) { prefs.edit().putString(LAST_ERROR, v).apply() }

    var lastConnectedAt: Long
        get() = prefs.getLong(LAST_CONNECTED, 0L)
        set(v) { prefs.edit().putLong(LAST_CONNECTED, v).apply() }

    /** Whether PushTokenWorker may register this device's Firebase token. On until
     *  the page says otherwise, as it was before there was a choice. */
    var firebaseWanted: Boolean
        get() = prefs.getBoolean(FIREBASE_WANTED, true)
        set(v) { prefs.edit().putBoolean(FIREBASE_WANTED, v).apply() }

    /** This installation, the same for both ways of being reached: the server keeps
     *  only one of them per installation, or every mail would ring twice. */
    val installId: String
        get() = synchronized(LOCK) {
            prefs.getString(INSTALL_ID, null) ?: UUID.randomUUID().toString().also {
                prefs.edit().putString(INSTALL_ID, it).commit()
            }
        }

    /** The server the user chose, as an origin; null before there is one. */
    fun chosenOrigin(): String? =
        originOf(app.getSharedPreferences("codexa_prefs", Context.MODE_PRIVATE).getString("server_url", null))

    fun configure(origin: String, deviceId: String, token: String, cursor: Long) {
        prefs.edit()
            .putString(ORIGIN, origin).putString(DEVICE_ID, deviceId).putString(TOKEN, token)
            .putLong(CURSOR, cursor).putBoolean(ENABLED, true).remove(LAST_ERROR)
            .commit()
    }

    fun clear(error: String? = null) {
        prefs.edit()
            .putBoolean(ENABLED, false).remove(ORIGIN).remove(DEVICE_ID).remove(TOKEN).remove(CURSOR)
            .putString(LAST_ERROR, error)
            .commit()
    }

    companion object {
        const val FILE = "hmelj_push"
        private val LOCK = Any()
        private const val ENABLED = "enabled"
        private const val ORIGIN = "origin"
        private const val DEVICE_ID = "deviceId"
        private const val TOKEN = "token"
        private const val CURSOR = "cursor"
        private const val INSTALL_ID = "installId"
        private const val LAST_ERROR = "lastError"
        private const val LAST_CONNECTED = "lastConnectedAt"
        private const val FIREBASE_WANTED = "firebaseWanted"

        fun originOf(url: String?): String? {
            val u = Uri.parse(url ?: return null)
            return if (u.scheme.isNullOrEmpty() || u.authority.isNullOrEmpty()) null else "${u.scheme}://${u.authority}"
        }
    }
}
