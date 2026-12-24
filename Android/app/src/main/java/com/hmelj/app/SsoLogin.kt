package com.hmelj.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.CookieManager
import android.widget.Toast
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Single sign-on from inside the app. The server's half, and why it is built
 * this way, is described in server/oidcApp.js.
 *
 *  1. The page navigates to /auth/oidc/start?app=1 (login page and Settings ›
 *     Login). [intercept] stops that and opens the same address in a Custom Tab,
 *     with a challenge whose verifier stays here.
 *  2. The browser signs in and opens <applicationId>://auth?code=…&state=….
 *     [SsoRedirectActivity] receives it and hands it to MainActivity.
 *  3. [handleRedirect] trades code and verifier for the session cookie, puts it
 *     into the WebView's cookie jar and loads the page the server names.
 *
 * The pending sign-in is on disk: Android may well end this process while the
 * browser is in front.
 */
class SsoLogin(
    private val activity: Activity,
    private val toolbarColor: () -> Int,
    private val userAgent: () -> String?,
    private val loadPage: (String) -> Unit
) {

    /** `origin` is the server's address as the page itself had it, which after a
     *  redirect from http to https is not the one that was typed in. */
    private class Pending(val origin: String, val state: String, val verifier: String, val link: Boolean)

    private val prefs = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /** True if `url` was the start of a sign-in and has been taken over. Without
     *  app=1 it is a server that cannot send anybody back here: left alone. */
    fun intercept(url: Uri, serverUrl: String?): Boolean {
        if (url.scheme != "https" && url.scheme != "http") return false
        if (url.path != START_PATH || url.getQueryParameter("app") == null) return false
        val serverHost = serverUrl?.let { Uri.parse(it).host } ?: return false
        if (!serverHost.equals(url.host, ignoreCase = true)) return false

        val linkTicket = url.getQueryParameter("link")
        val pending = Pending("${url.scheme}://${url.encodedAuthority}", random(16), random(32), linkTicket != null)
        save(pending)

        val start = Uri.parse(pending.origin + START_PATH).buildUpon()
            .appendQueryParameter("app", BuildConfig.APPLICATION_ID)
            .appendQueryParameter("challenge", challengeFor(pending.verifier))
            .appendQueryParameter("state", pending.state)
            .appendQueryParameter("remember", url.getQueryParameter("remember") ?: "1")
        if (linkTicket != null) start.appendQueryParameter("link", linkTicket)
        openBrowser(start.build())
        return true
    }

    private fun openBrowser(uri: Uri) {
        val tab = CustomTabsIntent.Builder()
            .setShowTitle(true)
            .setDefaultColorSchemeParams(
                CustomTabColorSchemeParams.Builder().setToolbarColor(toolbarColor()).build()
            )
            .build()
        // Named explicitly: otherwise Android may offer an installed Hmelj PWA,
        // which claims the server's address, instead of the browser.
        CustomTabsClient.getPackageName(activity, null)?.let { tab.intent.setPackage(it) }
        try {
            tab.launchUrl(activity, uri)
        } catch (e: Exception) {
            // No Custom Tabs here — any browser will do, the way back is the same.
            try {
                activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
            } catch (e2: Exception) {
                clear()
                toast(R.string.no_browser_for_signin)
            }
        }
    }

    /** The browser's answer, `redirect` being the whole <applicationId>://auth URL.
     *  Anything on the device can send one, so nothing in it is believed: it only
     *  counts with the state of the sign-in started here, and the server only
     *  takes the code together with that sign-in's verifier. */
    fun handleRedirect(redirect: Uri, serverUrl: String?) {
        if (redirect.isOpaque) return
        val code = redirect.getQueryParameter("code")
        val pending = load()
        if (pending == null || !sameString(pending.state, redirect.getQueryParameter("state") ?: "")) {
            if (code != null) toast(R.string.sso_not_started_here)
            return
        }
        clear() // one answer per sign-in
        // Pointed at another server in the meantime.
        if (!Uri.parse(pending.origin).host.equals(serverUrl?.let { Uri.parse(it).host }, ignoreCase = true)) return

        if (code == null) {
            // Cancelled or refused. The page has a sentence for each known error
            // and a general one for the rest.
            val error = redirect.getQueryParameter("error")?.takeIf { ERROR_CODE.matches(it) } ?: "failed"
            loadPage(pending.origin + (if (pending.link) "/?settings=security&oidc_link=" else "/login.html?oidc_error=") + error)
            return
        }
        redeem(pending, code)
    }

    /**
     * POST /auth/oidc/app, natively rather than from a page: there may be no page
     * (the process was restarted), and the request must be JSON, which a plain
     * WebView POST cannot send. It uses the WebView's cookies both ways.
     */
    private fun redeem(pending: Pending, code: String) {
        val ua = userAgent()
        val app = activity.applicationContext
        Thread {
            var answer: Answer? = null
            // The network can be asleep for a moment right after the switch back
            // from the browser.
            for (attempt in 1..ATTEMPTS) {
                try {
                    answer = post(pending, code, ua)
                    break
                } catch (e: IOException) {
                    if (attempt < ATTEMPTS) Thread.sleep(RETRY_DELAY_MS)
                } catch (e: Exception) {
                    answer = Answer(null, emptyList())
                    break
                }
            }
            val result = answer
            Handler(Looper.getMainLooper()).post {
                // The cookies are the sign-in; keep them even if the activity has
                // been recreated (dark mode, for one) while this was running.
                val jar = CookieManager.getInstance()
                result?.cookies?.forEach { jar.setCookie(pending.origin, it) }
                jar.flush()
                val to = result?.to
                when {
                    activity.isDestroyed -> Unit
                    result == null -> Toast.makeText(app, R.string.sso_server_unreachable, Toast.LENGTH_LONG).show()
                    to == null -> Toast.makeText(app, R.string.sso_failed, Toast.LENGTH_LONG).show()
                    else -> loadPage(pending.origin + to)
                }
            }
        }.start()
    }

    private class Answer(val to: String?, val cookies: List<String>)

    private fun post(pending: Pending, code: String, ua: String?): Answer {
        val body = JSONObject().put("code", code).put("verifier", pending.verifier).put("link", pending.link).toString()
        val conn = URL(pending.origin + REDEEM_PATH).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.instanceFollowRedirects = false // the verifier goes to this server only
            conn.connectTimeout = 15000
            conn.readTimeout = 15000
            conn.setRequestProperty("Content-Type", "application/json")
            if (ua != null) conn.setRequestProperty("User-Agent", ua)
            CookieManager.getInstance().getCookie(pending.origin)?.let { conn.setRequestProperty("Cookie", it) }
            conn.outputStream.use { it.write(body.toByteArray()) }
            val ok = conn.responseCode in 200..299
            val text = (if (ok) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            val to = try { JSONObject(text).optString("to") } catch (e: Exception) { "" }
            val cookies = conn.headerFields.entries
                .filter { it.key.equals("Set-Cookie", ignoreCase = true) }
                .flatMap { it.value }
            return Answer(to.takeIf { LOCAL_PATH.matches(it) }, cookies)
        } finally {
            conn.disconnect()
        }
    }

    /* ---- the pending sign-in ---- */

    // commit(), not apply(): it has to be on disk before the browser takes over.
    private fun save(p: Pending) {
        prefs.edit()
            .putString("origin", p.origin).putString("state", p.state).putString("verifier", p.verifier)
            .putBoolean("link", p.link).putLong("at", System.currentTimeMillis())
            .commit()
    }

    private fun load(): Pending? {
        val age = System.currentTimeMillis() - prefs.getLong("at", 0)
        if (age < 0 || age > PENDING_TTL_MS) { clear(); return null }
        return Pending(
            prefs.getString("origin", null) ?: return null,
            prefs.getString("state", null) ?: return null,
            prefs.getString("verifier", null) ?: return null,
            prefs.getBoolean("link", false)
        )
    }

    private fun clear() { prefs.edit().clear().commit() }

    private fun toast(text: Int) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    companion object {
        private const val PREFS_NAME = "hmelj_sso"
        private const val START_PATH = "/auth/oidc/start"
        private const val REDEEM_PATH = "/auth/oidc/app"
        /** The server gives a sign-in ten minutes at the identity provider. */
        private const val PENDING_TTL_MS = 12 * 60_000L
        private const val ATTEMPTS = 3
        private const val RETRY_DELAY_MS = 1500L
        private val ERROR_CODE = Regex("[a-z_]{1,32}")
        /** A path on the server, never another host ("//…"). */
        private val LOCAL_PATH = Regex("/(?![/\\\\])[A-Za-z0-9._~/?=&%-]*")

        /** Intent extra: the redirect URL, from SsoRedirectActivity to MainActivity. */
        const val EXTRA_REDIRECT = "hmelj_sso_redirect"

        private const val BASE64URL = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

        private fun random(bytes: Int): String =
            Base64.encodeToString(ByteArray(bytes).also { SecureRandom().nextBytes(it) }, BASE64URL)

        private fun challengeFor(verifier: String): String =
            Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()), BASE64URL)

        private fun sameString(a: String, b: String) = MessageDigest.isEqual(a.toByteArray(), b.toByteArray())
    }
}

/**
 * Where the browser's <applicationId>://auth link arrives. No screen of its own.
 *
 * Not an intent filter on MainActivity: the Custom Tab lies on top of it in the
 * same task, so singleTop would not find it and start a second MainActivity.
 * CLEAR_TOP from here closes the tab and reaches the existing one's onNewIntent.
 */
class SsoRedirectActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(SsoLogin.EXTRA_REDIRECT, intent.dataString)
        )
        finish()
    }
}
