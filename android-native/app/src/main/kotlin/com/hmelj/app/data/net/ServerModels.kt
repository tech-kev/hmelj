package com.hmelj.app.data.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/*
 * Die Antworten des Servers, soweit die App sie benutzt. Alles hat einen Vorgabewert: Ein
 * fehlendes Feld darf einen Abgleich nie scheitern lassen.
 */

/** `GET /api/session`, auch ohne Sitzung. */
@Serializable
data class SessionInfo(
    /** Fehlt nur, wenn dort kein hmelj antwortet. */
    val loggedIn: Boolean? = null,
    val username: String = "",
    val version: String = "",
    val passwordLogin: Boolean = true,
    val oidc: OidcInfo? = null,
)

@Serializable
data class OidcInfo(val label: String = "")

@Serializable
data class LoginRequest(val username: String, val password: String, val remember: Boolean = true)

@Serializable
data class LoginAnswer(val ok: Boolean = false, val totpRequired: Boolean = false, val ticket: String = "")

@Serializable
data class CodeRequest(val ticket: String, val code: String, val remember: Boolean = true)

@Serializable
data class SsoRequest(val code: String, val verifier: String, val link: Boolean)

@Serializable
data class DeviceRequest(val installId: String, val name: String, val ua: String)

@Serializable
data class DeviceAnswer(val token: String = "")

@Serializable
data class WireAccount(
    val id: String,
    val type: String = "imap",
    val label: String = "",
    val email: String = "",
    val color: String = "",
    val sentFolder: String = "",
    val draftsFolder: String = "",
    val trashFolder: String = "",
    val junkFolder: String = "",
    val archiveFolder: String = "",
    /** Bis wann ein Ordner nichts meldet: Pfad → Millisekunden seit 1970. */
    val folderMutes: JsonObject = JsonObject(emptyMap()),
    val disabled: Boolean = false,
    val imap: WireImap? = null,
)

@Serializable
data class WireImap(val host: String = "")

@Serializable
data class WireFolder(
    val path: String,
    val name: String = "",
    val delimiter: String? = null,
    val parent: String? = null,
    val specialUse: String? = null,
    val hidden: Boolean = false,
    val system: Boolean = false,
    val countsUnread: Boolean = true,
    val total: Int = 0,
    val unseen: Int = 0,
    val order: Int = 0,
    val uidv: String? = null,
    val rows: String = "pending",
    val archiveKnown: Boolean = false,
)

@Serializable
data class WirePerson(val name: String? = null, val address: String? = null)

@Serializable
data class WireRow(
    val folder: String,
    val uid: JsonPrimitive,
    val messageId: String? = null,
    val threadId: String? = null,
    val subject: String? = null,
    val subjectOriginal: String? = null,
    val from: WirePerson? = null,
    val to: List<WirePerson>? = null,
    val date: String? = null,
    val size: Long? = null,
    val seen: Boolean = false,
    val flagged: Boolean = false,
    val answered: Boolean = false,
    val forwarded: Boolean = false,
    val deleted: Boolean = false,
    val draft: Boolean = false,
    val hasAttachment: Boolean = false,
    val attachmentNames: String? = null,
    val preview: String? = null,
    val labels: List<String>? = null,
)

@Serializable
data class WireRemoved(val folder: String, val uid: JsonPrimitive)

@Serializable
data class WireRenamed(val from: String, val to: String)

/** `GET /api/changes`. */
@Serializable
data class ChangesPage(
    val cursor: String,
    val more: Boolean = false,
    val renamed: List<WireRenamed> = emptyList(),
    val reset: List<String> = emptyList(),
    val removed: List<WireRemoved> = emptyList(),
    val rows: List<WireRow> = emptyList(),
    val folders: List<WireFolder> = emptyList(),
    val foldersGone: List<String> = emptyList(),
    /** Beide nur auf der letzten Seite. */
    val ready: Boolean? = null,
    val pending: List<String> = emptyList(),
)

/** `POST /api/changes/rows`. */
@Serializable
data class RowsRequest(val folders: List<String>, val after: String?, val limit: Int)

@Serializable
data class RowsPage(val rows: List<WireRow>, val done: List<String>, val after: String? = null)

@Serializable
data class BodiesRequest(
    val uids: List<JsonPrimitive>,
    val neutral: Boolean = true,
    val whole: Boolean,
    /** Zu welcher Nummerierung [uids] gehören. Gilt am Server schon eine andere, antwortet er mit 409. */
    val uidv: String? = null,
)

/** `POST /api/messages/:folder/bodies`. Die Nachrichten bleiben JSON, das meiste davon braucht erst die offene Mail. */
@Serializable
data class BodiesAnswer(
    val messages: List<JsonObject> = emptyList(),
    val gone: List<JsonPrimitive> = emptyList(),
    val failed: List<JsonElement> = emptyList(),
    /** Zu jeder aus [failed]: `later` oder `unreadable`. Fehlt bei Servern bis 1.18.0. */
    val reasons: Map<String, String> = emptyMap(),
)

@Serializable
data class WireAttachment(
    val index: Int? = null,
    val filename: String? = null,
    val contentType: String? = null,
    val size: Long? = null,
    val cid: String? = null,
    val inlineUsed: Boolean = false,
)

/** Die Einstellungen des Nutzers am Server, soweit die App sie liest. Vorgaben wie dort. */
@Serializable
data class ServerSettings(
    val unifiedInbox: Boolean = true,
    val accountOrder: List<String> = emptyList(),
    val conversationView: Boolean = false,
    /** Beim Öffnen einer Unterhaltung alle Mails aufklappen. */
    val conversationExpandAll: Boolean = false,
    /** always, trusted, ask oder never. */
    val externalImages: String = "trusted",
    val trustedDomains: List<String> = emptyList(),
    val senderAuthBadge: Boolean = true,
    val unsubscribeButton: Boolean = true,
    val listGroupByDay: Boolean = true,
)
