package com.hmelj.app.login

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.edit
import androidx.core.net.toUri
import com.hmelj.app.BuildConfig
import com.hmelj.app.MainActivity
import java.security.MessageDigest
import java.security.SecureRandom
import kotlin.time.Duration.Companion.minutes
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Anmeldung über den SSO-Dienst im Browser. Die Hälfte des Servers steht in server/oidcApp.js.
 *
 * 1. [start] öffnet `/auth/oidc/start` in einem Custom Tab, mit dem Fingerabdruck eines
 *    Geheimnisses, das hier bleibt.
 * 2. Der Browser meldet an und öffnet `<applicationId>://auth?code=…&state=…`. Das fängt
 *    [SsoRedirectActivity] auf.
 * 3. [answer] prüft die Rückkehr. Danach tauscht [SignIn.withSso] Code und Geheimnis gegen
 *    die Sitzung.
 *
 * Die offene Anmeldung liegt auf der Platte: Android beendet die App gern, während der
 * Browser vorn ist.
 */
class SsoLogin(context: Context, private val now: () -> Long = System::currentTimeMillis) {
    sealed interface Answer {
        class Code(val base: HttpUrl, val code: String, val verifier: String) : Answer

        /** Im Browser abgebrochen, dazu gibt es nichts zu sagen. */
        data object Cancelled : Answer
        data class Failed(val reason: SignInError) : Answer
    }

    private val prefs = context.getSharedPreferences("sso", Context.MODE_PRIVATE)

    fun start(activity: Activity, base: HttpUrl): Boolean {
        val state = random(16)
        val verifier = random(32)
        prefs.edit(commit = true) {
            putString(BASE, base.toString()).putString(STATE, state).putString(VERIFIER, verifier).putLong(AT, now())
        }
        val url = base.newBuilder().addPathSegments("auth/oidc/start")
            .addQueryParameter("app", BuildConfig.APPLICATION_ID)
            .addQueryParameter("challenge", challenge(verifier))
            .addQueryParameter("state", state)
            .addQueryParameter("remember", "1")
            .build().toString().toUri()
        val tab = CustomTabsIntent.Builder().setShowTitle(true).build()
        // Ausdrücklich ein Browser: Eine installierte hmelj-Webapp beansprucht dieselbe Adresse.
        CustomTabsClient.getPackageName(activity, null)?.let { tab.intent.setPackage(it) }
        for (open in listOf({ tab.launchUrl(activity, url) }, { activity.startActivity(Intent(Intent.ACTION_VIEW, url)) })) {
            try {
                open()
                return true
            } catch (_: ActivityNotFoundException) {
                // Nächster Weg, der Rückweg ist derselbe.
            }
        }
        prefs.edit { clear() }
        return false
    }

    /** Jede App auf dem Handy kann diese Adresse öffnen. Es zählt nur, was zur hier begonnenen Anmeldung passt. */
    fun answer(redirect: Uri): Answer {
        if (redirect.isOpaque) return Answer.Cancelled
        val base = prefs.getString(BASE, null)?.toHttpUrlOrNull()
        val state = prefs.getString(STATE, null)
        val verifier = prefs.getString(VERIFIER, null)
        val fresh = now() - prefs.getLong(AT, 0) in 0..VALID_FOR
        val given = redirect.getQueryParameter("state").orEmpty()
        if (base == null || state == null || verifier == null || !fresh || !MessageDigest.isEqual(state.toByteArray(), given.toByteArray())) {
            return if (redirect.getQueryParameter("code") != null) Answer.Failed(SignInError.SSO_NOT_STARTED) else Answer.Cancelled
        }
        // Eine Antwort je Anmeldung.
        prefs.edit(commit = true) { clear() }
        redirect.getQueryParameter("code")?.let { return Answer.Code(base, it, verifier) }
        return when (redirect.getQueryParameter("error")) {
            "cancelled" -> Answer.Cancelled
            "unavailable" -> Answer.Failed(SignInError.SSO_UNAVAILABLE)
            "disabled" -> Answer.Failed(SignInError.NOT_ALLOWED)
            else -> Answer.Failed(SignInError.SSO_FAILED)
        }
    }

    companion object {
        private const val BASE = "base"
        private const val STATE = "state"
        private const val VERIFIER = "verifier"
        private const val AT = "at"
        private val VALID_FOR = 12.minutes.inWholeMilliseconds

        private fun random(bytes: Int) = encode(ByteArray(bytes).also { SecureRandom().nextBytes(it) })

        fun challenge(verifier: String) = encode(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray()))

        private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }
}

/** Nimmt die Rückkehr aus dem Browser an und schließt dabei dessen Fenster über der App. */
class SsoRedirectActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(
            Intent(this, MainActivity::class.java).setAction(ACTION).setData(intent.data)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        )
        finish()
    }

    companion object {
        const val ACTION = "com.hmelj.app.SSO"
    }
}
