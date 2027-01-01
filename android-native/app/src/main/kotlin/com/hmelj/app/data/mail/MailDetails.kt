package com.hmelj.app.data.mail

import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.WirePerson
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
) {
    @Serializable
    data class Headers(val auth: SenderAuth? = null, val listUnsubscribe: JsonElement? = null, val dispositionNotificationTo: JsonElement? = null)

    val newsletter: Boolean get() = headers.listUnsubscribe is JsonObject && (unsubscribed == null || unsubscribed == JsonNull)
    val wantsReceipt: Boolean get() = headers.dispositionNotificationTo.let { it != null && it != JsonNull && it != JsonPrimitive("") }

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
