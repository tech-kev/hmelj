package com.hmelj.app.data.compose

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

/* Was der Server rund ums Schreiben liefert und bekommt. Alles hat einen Vorgabewert, siehe ServerModels. */

/** `GET /api/identities`. */
@Serializable
data class WireIdentity(
    val id: String,
    val name: String = "",
    val email: String = "",
    val accountId: String = "",
    val default: Boolean = false,
    val signatures: List<WireSignature> = emptyList(),
    val defaultSignatureId: String? = null,
    /** new, new-reply, always oder never. */
    val signatureOn: String? = null,
    val signatureDelimiter: Boolean = true,
    /** Darf jede Adresse dieser Domain als Absender benutzen. */
    val catchAllDomain: String? = null,
)

@Serializable
data class WireSignature(val id: String = "", val name: String = "", val html: String = "")

/** `GET /api/templates`. */
@Serializable
data class WireTemplate(val id: String = "", val name: String = "", val html: String = "")

@Serializable
data class WireContact(val name: String? = null, val email: String? = null)

/** `GET /api/contact-groups`. Der Server löst `👥 Name` beim Senden auf. */
@Serializable
data class WireGroup(val name: String = "", val members: JsonElement? = null)

/** Zu welcher Mail ein angefangener Entwurf gehört, aus `GET /api/draft-state`. */
@Serializable
data class WireDraftState(val links: List<Link> = emptyList(), val counts: Map<String, Count> = emptyMap()) {
    @Serializable
    data class Link(
        val original: Original? = null, val draftUid: JsonPrimitive? = null, val draftFolder: String = "", val draftAccountId: String = "", val kind: String = "",
    )

    @Serializable
    data class Original(val accountId: String = "", val folder: String = "", val uid: JsonPrimitive? = null)

    @Serializable
    data class Count(val folder: String = "", val total: Int = 0)
}

/** Die Mail, auf die geantwortet oder die weitergeleitet wird, für `original` in der Anfrage. */
@Serializable
data class OriginalRef(val accountId: String, val folder: String, val uid: JsonPrimitive, val uidv: String? = null, val kind: String)

/** Ein Anhang einer vorhandenen Mail, für `ref` in der Anfrage. */
@Serializable
data class AttachmentRef(val account: String, val folder: String, val uid: JsonPrimitive, val uidv: String? = null, val messageId: String? = null, val index: Int)

/** Ein Eintrag von `GET /api/sends` und `send` in der Antwort auf `POST /api/send`. */
@Serializable
data class WireSend(
    val sendKey: String = "",
    val state: String = "unknown",
    val id: String? = null,
    val messageId: String? = null,
    val scheduled: Boolean = false,
    val sendAt: Long? = null,
    val attempts: Int = 0,
    val error: String? = null,
    val rejected: List<String> = emptyList(),
    /** drafts oder scheduled. */
    val keptIn: String? = null,
    val draft: Draft? = null,
) {
    @Serializable
    data class Draft(val account: String = "", val folder: String = "", val uid: JsonPrimitive? = null)
}

@Serializable
data class SendAnswer(val send: WireSend? = null)

@Serializable
data class SendsAnswer(val sends: List<WireSend> = emptyList())

@Serializable
data class DraftAnswer(val ok: Boolean = false, val uid: JsonPrimitive? = null, val uidv: String? = null)

/** Ein Eintrag von `GET /api/scheduled`. */
@Serializable
data class WireScheduled(
    val id: String,
    val sendAt: Long = 0,
    /** pending, sending, failed oder unresolved. */
    val state: String = "pending",
    val lastError: String? = null,
    val subject: String = "",
    val to: String = "",
    val cc: String = "",
    val bcc: String = "",
    val identityId: String? = null,
    val attachmentCount: Int = 0,
    val undo: Boolean = false,
)

/** `GET /api/follow-ups`. */
@Serializable
data class WireFollowUps(val due: List<FollowUp> = emptyList(), val upcoming: List<FollowUp> = emptyList())

@Serializable
data class FollowUp(
    val id: String,
    val accountId: String = "",
    val messageId: String? = null,
    val subject: String = "",
    val to: String = "",
    val sentAt: Long = 0,
    val dueAt: Long = 0,
    val folder: String? = null,
    val uid: JsonPrimitive? = null,
)
