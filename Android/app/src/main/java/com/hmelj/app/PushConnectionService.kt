package com.hmelj.app

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.net.HttpURLConnection
import java.util.concurrent.Executors
import kotlin.random.Random

/**
 * Holds one connection to the user's server and turns what comes over it into
 * notifications: new mail with the app closed, without Firebase — the way K-9
 * and ntfy do it.
 *
 * It is a foreground service because Android ends everything else shortly after
 * the app leaves the screen. The price is a permanent notification; it is silent,
 * folded up, on a channel of its own that can be switched off without stopping
 * anything. Why the type is specialUse is in the manifest.
 *
 * What brings the connection back, fastest first:
 *   - the network callback, when the phone changes from Wi-Fi to mobile
 *   - the backoff below, when the server was away
 *   - an alarm every quarter of an hour that also fires in Doze, for a
 *     connection that died without anybody noticing
 *   - PushCatchupWorker, for a service Android has ended
 *   - PushReceiver after a reboot or an update; opening the app
 * Nothing is lost in between: the server is asked for everything after `cursor`.
 */
class PushConnectionService : Service() {

    private val lock = Object()
    private lateinit var store: PushStore
    private lateinit var wake: PowerManager.WakeLock
    private var thread: Thread? = null
    private var callback: ConnectivityManager.NetworkCallback? = null
    private val cutter = Executors.newSingleThreadExecutor()

    @Volatile private var stopping = false
    @Volatile private var connection: HttpURLConnection? = null
    @Volatile private var lastHeard = 0L
    private var network: Network? = null       // guarded by lock, like the next two
    private var hasNetwork = true
    private var retryNow = false
    private var shownStatus = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        store = PushStore(this)
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hmelj:push").apply { setReferenceCounted(false) }
        createChannel(this)
        // Before anything else, and also when it turns out there is nothing to do:
        // whoever starts a foreground service owes Android this call within seconds.
        if (!enterForeground()) { stopping = true; stopSelf(); return }
        if (!store.enabled) { stopping = true; stopSelf(); return }
        instance = this
        watchNetwork()
        scheduleCheck(this)
        thread = Thread({ loop() }, "hmelj-push").also { it.start() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Started a second time while running: Android wants to see the call again.
        if (!stopping && !enterForeground()) stopSelf()
        return if (stopping) START_NOT_STICKY else START_STICKY
    }

    override fun onDestroy() {
        stopping = true
        if (instance === this) { instance = null; connected = false }
        callback?.let {
            try { (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it) } catch (e: Exception) { /* was not registered */ }
        }
        synchronized(lock) { retryNow = true; lock.notifyAll() }
        cut()
        cutter.shutdown()
        if (!store.enabled) cancelCheck(this)
        super.onDestroy()
    }

    /* ---------- the connection ---------- */

    private fun loop() {
        var failures = 0
        while (!stopping) {
            val origin = store.origin
            val token = store.token
            if (!store.enabled || origin == null || token == null) { stopSelf(); return }
            synchronized(lock) {
                if (!hasNetwork) {
                    status(R.string.push_status_offline)
                    while (!hasNetwork && !retryNow && !stopping) lock.wait()
                }
                retryNow = false
            }
            if (stopping) return
            if (failures == 0) status(R.string.push_status_connecting)
            var wasUp = false
            try {
                hold(15_000)
                lastHeard = SystemClock.elapsedRealtime()
                PushClient.stream(
                    origin, token, store.cursor,
                    opened = { connection = it; if (stopping) cut() },
                    connected = {
                        wasUp = true
                        failures = 0
                        connected = true
                        store.lastConnectedAt = System.currentTimeMillis()
                        store.lastError = null
                        status(R.string.push_status_connected)
                        Log.i(TAG, "Connected")
                    },
                    alive = { lastHeard = SystemClock.elapsedRealtime() },
                    event = { name, id, data ->
                        hold(15_000)
                        when (name) {
                            "notify" -> PushInbox.notify(this, store, id, data)
                            "badge", "hello" -> PushInbox.badge(this, data)
                            "cursor" -> store.cursor = data.optLong("cursor")
                        }
                    },
                )
                // Ended in good order: the server restarts, or a newer connection of
                // this same phone has taken over.
                Log.i(TAG, "Connection closed by the server")
            } catch (e: PushHttpException) {
                if (e.revoked) { connected = false; PushControl.revoked(this, token); if (store.enabled) continue else return }
                fail(e)
            } catch (e: Exception) {
                fail(e)
            } finally {
                connection = null
                connected = false
            }
            if (stopping) return
            failures++
            // Nothing is said about the seconds of a server restart.
            if (failures > 2) status(R.string.push_status_retrying)
            pause(if (wasUp) 1 else failures)
        }
    }

    private fun fail(e: Exception) {
        if (stopping) return
        store.lastError = e.message ?: e.javaClass.simpleName
        Log.i(TAG, "Connection lost: ${e.javaClass.simpleName} ${e.message}")
    }

    /** 2 s, 4 s, 8 s … 5 min, give or take a fifth, so that many phones do not all
     *  knock at the same second after the server was away. */
    private fun pause(failures: Int) {
        val base = minOf(MAX_PAUSE_MS, 2_000L shl minOf(failures - 1, 8))
        val until = SystemClock.elapsedRealtime() + (base * (0.8 + Random.nextDouble() * 0.4)).toLong()
        synchronized(lock) {
            while (!retryNow && !stopping) {
                val left = until - SystemClock.elapsedRealtime()
                if (left <= 0) break
                lock.wait(left)
            }
        }
    }

    /** Ends the current connection; the loop makes the next one. */
    private fun cut() {
        val c = connection ?: return
        // Closing a TLS connection writes to the network, which the main thread may not.
        try { cutter.execute { try { c.disconnect() } catch (e: Exception) { /* gone already */ } } } catch (e: Exception) { /* shutting down */ }
    }

    private fun reconnect(why: String, onlyIfDown: Boolean) {
        val silent = SystemClock.elapsedRealtime() - lastHeard
        // Heard from within the last two pings: nothing is wrong with it.
        if (connected && (onlyIfDown || why == "alarm") && silent < 100_000) return
        Log.i(TAG, "Reconnecting ($why)")
        hold(20_000)
        synchronized(lock) { retryNow = true; lock.notifyAll() }
        cut()
    }

    /** Keeps the processor on while something is being done. Timed, always: a wake
     *  lock nobody releases empties the battery. */
    private fun hold(ms: Long) {
        try { wake.acquire(ms) } catch (e: Exception) { /* not worth failing for */ }
    }

    private fun watchNetwork() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(n: Network) {
                val changed = synchronized(lock) {
                    val first = network == null && hasNetwork
                    val other = network != n
                    network = n
                    hasNetwork = true
                    other && !first
                }
                // The old connection belongs to a network that is gone, whether it
                // has noticed or not.
                if (changed) reconnect("network", onlyIfDown = false)
            }
            override fun onLost(n: Network) {
                synchronized(lock) { if (network == n) { network = null; hasNetwork = false } else return }
                cut()
            }
        }
        try {
            cm.registerDefaultNetworkCallback(cb)
            callback = cb
            if (cm.activeNetwork == null) synchronized(lock) { hasNetwork = false }
        } catch (e: Exception) { Log.w(TAG, "No network callback: ${e.message}") } // the backoff does it alone then
    }

    /* ---------- the permanent notification ---------- */

    private fun enterForeground(): Boolean = try {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(if (shownStatus != 0) shownStatus else R.string.push_status_connecting), type)
        true
    } catch (e: Exception) { // not allowed from the background after all
        Log.i(TAG, "Not allowed to run in the foreground: ${e.message}")
        false
    }

    private fun status(text: Int) {
        if (stopping || shownStatus == text) return
        shownStatus = text
        // Not through NotificationManagerCompat: that asks for POST_NOTIFICATIONS,
        // which a foreground service's own notification does not need.
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIFICATION_ID, notification(text))
    }

    private fun notification(text: Int): Notification {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            flags,
        )
        val hide = PendingIntent.getActivity(
            this, 1,
            Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            flags,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ContextCompat.getColor(this, R.color.notification_accent))
            .setContentTitle(getString(R.string.push_channel_name))
            .setContentText(getString(text))
            .setContentIntent(open)
            .addAction(0, getString(R.string.push_action_hide), hide)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setLocalOnly(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
            .build()
    }

    companion object {
        private const val TAG = "HmeljPush"
        private const val CHANNEL = "hmelj_connection"
        private const val NOTIFICATION_ID = -1001
        private const val MAX_PAUSE_MS = 5 * 60_000L
        private const val CHECK_EVERY_MS = 15 * 60_000L

        @Volatile private var instance: PushConnectionService? = null
        @Volatile var connected = false
            private set
        val running: Boolean get() = instance != null

        /** Tells a running service to look at its connection again. */
        fun poke(why: String, onlyIfDown: Boolean = false) { instance?.reconnect(why, onlyIfDown) }

        /** LOW, not MIN: for a foreground service on a MIN channel Android shows a
         *  more prominent notification of its own. */
        private fun createChannel(context: Context) {
            val channel = NotificationChannel(CHANNEL, context.getString(R.string.push_channel_name), NotificationManager.IMPORTANCE_LOW).apply {
                description = context.getString(R.string.push_channel_description)
                setShowBadge(false)
                setSound(null, null)
                enableVibration(false)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            }
            (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(channel)
        }

        private fun checkIntent(context: Context): PendingIntent = PendingIntent.getBroadcast(
            context, 0, Intent(context, PushReceiver::class.java).setAction(PushReceiver.ACTION_CHECK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        /** The next look at the connection. Inexact, but let through in Doze, where
         *  the read timeout of a connection does not run while the processor sleeps. */
        fun scheduleCheck(context: Context) {
            val am = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_EVERY_MS, checkIntent(context))
        }

        fun cancelCheck(context: Context) {
            (context.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(checkIntent(context))
        }
    }
}
