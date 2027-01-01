package com.hmelj.app.sync

import android.util.Log
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerResult
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Warum es mit einer einzelnen Mail gerade nicht weitergeht. Sie wartet dann länger, die anderen nicht. */
data class Trouble(/** Siehe [DraftError]. */ val error: String, val text: String? = null) {
    /** Das muss der Nutzer gleich wissen, von selbst wird es nicht besser. */
    val urgent get() = error == DraftError.PHONE_FULL

    companion object {
        fun of(result: ServerResult.Rejected) = Trouble(DraftError.TROUBLE, (result.details["error"] as? JsonPrimitive)?.contentOrNull)

        /** Was auf dem Handy schiefging. Mit der Verbindung hat es nichts zu tun. */
        fun of(cause: Throwable): Trouble {
            Log.w("hmelj", "Etwas im Ausgang wartet: ${cause.javaClass.name}")
            val full = generateSequence(cause) { it.cause }.take(8).any { e -> FULL.any { it in e.message.orEmpty() } }
            return Trouble(if (full) DraftError.PHONE_FULL else DraftError.PHONE)
        }

        private val FULL = listOf("ENOSPC", "No space left", "disk is full")
    }
}

/** Der ganze Durchgang endet: Es gibt keine Verbindung zu hmelj oder keine gültige Sitzung. */
internal class Halt(val state: Drained) : Exception() {
    override fun fillInStackTrace(): Throwable = this
}

/** Auf diese eine Anfrage kam keine Antwort. Ob hmelj überhaupt da ist, muss sich erst zeigen. */
internal class NoAnswer : Exception() {
    override fun fillInStackTrace(): Throwable = this
}

/** Der Server kann diese eine Anfrage gerade nicht erfüllen. */
internal class Refused(val trouble: Trouble) : Exception() {
    override fun fillInStackTrace(): Throwable = this
}

internal fun noAnswer(result: ServerResult.Failure): Nothing = throw when (result) {
    ServerResult.SignedOut -> Halt(Drained.SIGNED_OUT)
    ServerResult.Offline -> NoAnswer()
    is ServerResult.Rejected -> Refused(Trouble.of(result))
}

/**
 * Was „offline“ heißt, für beide Ausgänge: Auf eine Anfrage kam nichts Brauchbares zurück, und auch
 * nach den Konten gefragt antwortet hmelj nicht. Null: Es ist da, es lag an der einen Anfrage.
 */
internal suspend fun silenceOf(client: ServerClient): Drained? = when (client.get("api/accounts", JsonElement.serializer(), telling = true)) {
    ServerResult.SignedOut -> Drained.SIGNED_OUT
    ServerResult.Offline -> Drained.OFFLINE
    else -> null
}
