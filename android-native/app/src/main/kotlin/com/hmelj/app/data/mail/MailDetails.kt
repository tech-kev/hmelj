package com.hmelj.app.data.mail

import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.WirePerson
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Was nur die offene Mail braucht, aus `MailBodyEntity.details`. */
@Serializable
data class MailDetails(
    val to: List<WirePerson> = emptyList(),
    val cc: List<WirePerson> = emptyList(),
    val bcc: List<WirePerson> = emptyList(),
    val replyTo: List<WirePerson> = emptyList(),
    /** high, normal oder low. */
    val priority: String? = null,
    val headers: Headers = Headers(),
    /** Von diesem Newsletter ist der Nutzer schon abgemeldet. */
    val unsubscribed: JsonElement? = null,
    val from: List<WirePerson> = emptyList(),
    val messageId: String? = null,
    val inReplyTo: String? = null,
    /** Ein Text mit Leerzeichen dazwischen, bei manchen Mailservern eine Liste. */
    val references: JsonElement? = null,
    /** Nur bei Entwürfen: bleibt über alle Fassungen gleich. */
    val draftId: String? = null,
    /** Eine Einladung oder was sonst an Kalenderpost darin steckt, siehe [invited]. */
    val invitation: JsonElement? = null,
    /** Die Lesebestätigung ist schon hinaus, von welchem Programm auch immer. */
    val receiptSent: Boolean = false,
    /** Eine Antwort ist unterwegs, und ob sie ankam, weiß die App noch nicht. */
    val pending: PendingAnswer? = null,
) {
    @Serializable
    data class Headers(val auth: SenderAuth? = null, val listUnsubscribe: JsonElement? = null, val dispositionNotificationTo: JsonElement? = null)

    /** Der Weg aus diesem Newsletter, den der Absender nennt oder der Server in der Mail gefunden hat. */
    val wayOut: WayOut? by lazy { read(headers.listUnsubscribe, WayOut.serializer()) }
    val left: Left? by lazy { read(unsubscribed, Left.serializer()) }
    val newsletter: Boolean get() = wayOut != null && left == null
    val wantsReceipt: Boolean get() = !receiptSent && headers.dispositionNotificationTo.let { it != null && it != JsonNull && it != JsonPrimitive("") }

    /** Für sich gelesen: Ein unerwarteter Kalender soll nicht die ganze Mail verderben. */
    val invited: Invitation? by lazy { read(invitation, Invitation.serializer()) }

    private fun <T> read(json: JsonElement?, type: KSerializer<T>): T? = (json as? JsonObject)?.let { runCatching { ServerJson.decodeFromJsonElement(type, it) }.getOrNull() }

    companion object {
        fun parse(json: String): MailDetails = runCatching { ServerJson.decodeFromString(serializer(), json) }.getOrDefault(MailDetails())
    }
}

/** Was der empfangende Mailserver zur Echtheit des Absenders sagt. */
@Serializable
data class SenderAuth(
    /** pass, fail, partial oder none. */
    val verdict: String = "none",
    val spf: String? = null,
    val dkim: String? = null,
    val dmarc: String? = null,
    val dkimDomain: String? = null,
)
