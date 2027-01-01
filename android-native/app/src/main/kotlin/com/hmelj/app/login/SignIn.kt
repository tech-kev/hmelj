package com.hmelj.app.login

import com.hmelj.app.data.net.CodeRequest
import com.hmelj.app.data.net.LoginAnswer
import com.hmelj.app.data.net.LoginRequest
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.SessionInfo
import com.hmelj.app.data.net.SsoRequest
import com.hmelj.app.data.session.Session
import com.hmelj.app.data.session.SessionCookies
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonObject
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Ein hmelj, das unter der eingegebenen Adresse geantwortet hat. */
data class FoundServer(val base: HttpUrl, val info: SessionInfo) {
    /** Passwort und Mails gingen lesbar durchs Netz. Ohne ausdrückliche Zustimmung sendet die App dorthin nichts. */
    val unencrypted: Boolean get() = !base.isHttps
}

sealed interface SignInResult {
    data class Done(val session: Session) : SignInResult

    /** Der Server verlangt den zweiten Faktor. */
    data class CodeNeeded(val attempt: CodeAttempt) : SignInResult
    data class Failed(val reason: SignInError) : SignInResult
}

enum class SignInError(val text: String) {
    WRONG_PASSWORD("Benutzername oder Passwort stimmt nicht."),
    WRONG_CODE("Der Code passt nicht. Nimm den nächsten."),
    START_OVER("Der Code hat nicht gepasst. Gib noch einmal dein Passwort ein."),
    LOCKED("Zu viele Versuche. Warte ein paar Minuten."),
    NOT_ALLOWED("Mit diesem Konto geht die Anmeldung hier nicht."),
    OFFLINE("Der Server antwortet gerade nicht. Versuch es gleich noch einmal."),
    SSO_FAILED("Die Anmeldung über SSO hat nicht geklappt."),
    SSO_NOT_STARTED("Diese Anmeldung wurde nicht hier begonnen. Starte sie noch einmal."),
    SSO_UNAVAILABLE("Der SSO-Dienst antwortet gerade nicht."),
    NO_BROWSER("Für SSO brauchst du einen Browser auf dem Handy."),
}

/**
 * Anmeldung bis zum Code. Das Passwort bleibt im Speicher: Der Server verbraucht das Ticket mit
 * jedem falschen Code. Beendet Android die App, während der Nutzer den Code holt, bleibt nur
 * [saved]. Für einen Versuch reicht das.
 */
class CodeAttempt(val base: HttpUrl, val username: String, internal val password: String?, internal val ticket: String, internal val cookies: SessionCookies) {
    fun saved(): ArrayList<String> = arrayListOf(base.toString(), username, ticket).apply { addAll(cookies.all()) }

    companion object {
        fun restored(saved: List<String>): CodeAttempt? {
            val base = saved.firstOrNull()?.toHttpUrlOrNull()?.takeIf { saved.size >= 3 } ?: return null
            return CodeAttempt(base, saved[1], null, saved[2], SessionCookies(base, saved.drop(3)))
        }
    }
}

/** Die Wege zu einer Sitzung. Speichert nichts, das macht der Aufrufer mit dem Ergebnis. */
class SignIn(private val connect: (HttpUrl, SessionCookies) -> ServerClient = { base, cookies -> ServerClient(base, cookies) }) {

    /**
     * Sucht hmelj unter der Adresse, wie sie getippt wurde. Ohne Vorsatz zuerst mit HTTPS. Ein
     * Server, bei dem es schon einmal verschlüsselt ging ([known]), wird nie ohne gesucht.
     */
    suspend fun find(input: String, known: HttpUrl? = null): FoundServer? {
        for (base in candidates(input)) {
            if (!base.isHttps && "://" !in input && known?.isHttps == true && known.host == base.host) continue
            val info = (connect(base, SessionCookies(base)).get("api/session", SessionInfo.serializer()) as? ServerResult.Success)?.value
            if (info?.loggedIn != null) return FoundServer(base, info)
        }
        return null
    }

    suspend fun withPassword(base: HttpUrl, username: String, password: String): SignInResult {
        val cookies = SessionCookies(base)
        val answer = when (val result = connect(base, cookies).post("api/login", LoginRequest(username, password), LoginRequest.serializer(), LoginAnswer.serializer())) {
            is ServerResult.Success -> result.value
            is ServerResult.Failure -> return SignInResult.Failed(errorOf(result, SignInError.WRONG_PASSWORD))
        }
        if (answer.totpRequired) return SignInResult.CodeNeeded(CodeAttempt(base, username, password, answer.ticket, cookies))
        return finish(base, cookies)
    }

    /** Ein falscher Code liefert mit dem Fehler gleich einen neuen Versuch, sofern der Server mitmacht und das Passwort noch da ist. */
    suspend fun withCode(attempt: CodeAttempt, code: String): Pair<SignInResult, CodeAttempt> {
        val client = connect(attempt.base, attempt.cookies)
        val failure = when (val result = client.post("api/login/totp", CodeRequest(attempt.ticket, code), CodeRequest.serializer(), LoginAnswer.serializer())) {
            is ServerResult.Success -> return finish(attempt.base, attempt.cookies) to attempt
            is ServerResult.Failure -> SignInResult.Failed(errorOf(result, SignInError.WRONG_CODE))
        }
        if (failure.reason != SignInError.WRONG_CODE) return failure to attempt
        val next = withPassword(attempt.base, attempt.username, attempt.password ?: return SignInResult.Failed(SignInError.START_OVER) to attempt)
        return failure to ((next as? SignInResult.CodeNeeded)?.attempt ?: attempt)
    }

    /** Tauscht den Code aus dem Browser gegen eine Sitzung. */
    suspend fun withSso(base: HttpUrl, code: String, verifier: String): SignInResult {
        val cookies = SessionCookies(base)
        val client = connect(base, cookies)
        var last: ServerResult.Failure = ServerResult.Offline
        repeat(SSO_ATTEMPTS) { attempt ->
            // Gleich nach dem Wechsel aus dem Browser schläft das Netz manchmal noch.
            if (attempt > 0) delay(SSO_PAUSE_MS)
            when (val result = client.post("auth/oidc/app", SsoRequest(code, verifier, link = false), SsoRequest.serializer(), JsonObject.serializer())) {
                is ServerResult.Success -> return finish(base, cookies)
                is ServerResult.Failure -> last = result
            }
            if (last != ServerResult.Offline) return SignInResult.Failed(SignInError.SSO_FAILED)
        }
        return SignInResult.Failed(SignInError.OFFLINE)
    }

    private suspend fun finish(base: HttpUrl, cookies: SessionCookies): SignInResult =
        when (val result = connect(base, cookies).get("api/session", SessionInfo.serializer())) {
            is ServerResult.Success -> if (result.value.loggedIn == true) SignInResult.Done(Session(base.toString(), result.value.username, cookies.all()))
            else SignInResult.Failed(SignInError.NOT_ALLOWED)
            is ServerResult.Failure -> SignInResult.Failed(SignInError.OFFLINE)
        }

    private fun errorOf(failure: ServerResult.Failure, wrong: SignInError): SignInError = when (failure) {
        ServerResult.Offline -> SignInError.OFFLINE
        ServerResult.SignedOut -> wrong
        is ServerResult.Rejected -> when (failure.status) {
            429 -> SignInError.LOCKED
            400 -> wrong
            else -> SignInError.NOT_ALLOWED
        }
    }

    companion object {
        private const val SSO_ATTEMPTS = 3
        private const val SSO_PAUSE_MS = 1_500L

        fun candidates(input: String): List<HttpUrl> {
            val typed = input.trim().trimEnd('/')
            if (typed.isEmpty() || typed.any { it.isWhitespace() }) return emptyList()
            val withScheme = if ("://" in typed) listOf(typed) else listOf("https://$typed", "http://$typed")
            return withScheme.mapNotNull { "$it/".toHttpUrlOrNull()?.newBuilder()?.query(null)?.fragment(null)?.build() }
        }
    }
}
