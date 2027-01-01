package com.hmelj.app.data.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/*
 * Die Antworten des Servers, soweit die App sie benutzt. Alles hat einen Vorgabewert: Ein
 * fehlendes Feld darf einen Abgleich nie scheitern lassen.
 */

/** Eine Mail in `POST /api/actions`, oder ein Eintrag von „Zurückgestellt“ oder „Wieder da“. */
@Serializable
data class ActionMail(
    val folder: String? = null,
    val uid: JsonPrimitive? = null,
    val uidv: String? = null,
    val messageId: String? = null,
    val snoozeId: String? = null,
    val returnedId: String? = null,
)

@Serializable
data class ActionRequest(
    val id: String,
    val kind: String,
    val at: Long,
    val mails: List<ActionMail>? = null,
    val add: List<String>? = null,
    val remove: List<String>? = null,
    val target: String? = null,
    val box: String? = null,
    val revert: Boolean? = null,
    val wakeAt: Long? = null,
    val of: String? = null,
)

@Serializable
data class ActionNow(val folder: String = "", val uid: JsonPrimitive? = null, val uidv: String? = null)

@Serializable
data class ActionMailResult(val status: String = "", val now: ActionNow? = null, val reason: String? = null, val snoozeId: String? = null)

@Serializable
data class ActionAnswer(val mails: List<ActionMailResult> = emptyList(), val cancelled: Boolean = false)

/** `GET /api/snoozed`. */
@Serializable
data class WireSnoozed(
    val id: String,
    val wakeAt: Long = 0,
    val accountId: String = "",
    /** Wo sie schläft, und woher sie kam. */
    val folder: String = "",
    val from: String = "",
    val uid: JsonPrimitive? = null,
    val subject: String? = null,
    val fromAddr: String? = null,
    val fromName: String? = null,
    val lastError: String? = null,
)

@Serializable
data class WireReturned(val ids: List<String> = emptyList(), val since: Long = 0, val top: Boolean = false)

/** Eine Seite von `GET /api/messages/:folder`, nur für „Wieder da“. */
@Serializable
data class ListPage(val messages: List<ListRow> = emptyList())

@Serializable
data class ListRow(val uid: JsonPrimitive? = null, val folder: String? = null, val messageId: String? = null, val returned: WireReturned? = null)

@Serializable
data class JobGroup(val folder: String, val uids: List<JsonPrimitive>, val uidv: String? = null)

/** `POST /api/jobs`. */
@Serializable
data class JobRequest(
    val op: String, val groups: List<JobGroup>, val target: String? = null, val add: List<String>? = null, val remove: List<String>? = null, val box: String? = null,
)

@Serializable
data class WireJob(val id: String, val accountId: String = "", val type: String = "", val status: String = "", val total: Int = 0, val done: Int = 0, val failed: Int = 0)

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
    /** Zu jeder aus [failed]: `later`, `unreadable` oder `login-rejected`. Fehlt bei Servern bis 1.18.0. */
    val reasons: Map<String, String> = emptyMap(),
    /** Sekunden, wenn der Mailserver mitten in der Anfrage die Anmeldung ablehnte. */
    val retryAfter: Long? = null,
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
    /** trash, flag (nur zum Löschen vormerken) oder expunge (sofort endgültig). */
    val deleteBehavior: String = "trash",
    val markReadOnDelete: Boolean = true,
    /** never, immediate, delay oder manual. */
    val autoMarkRead: String = "delay",
    /** Sekunden, bei `delay`. */
    val autoMarkReadDelay: Double = 2.0,
    /** So lange hält der Server eine Mail zurück, damit sie sich zurücknehmen lässt. */
    val undoSendSeconds: Int = 10,
    /** below, above oder none. */
    val replyQuotePosition: String = "below",
    val attachmentReminder: Boolean = true,
    val subjectReminder: Boolean = true,
    val replyAllNudge: Boolean = true,
    val requestReadReceipt: Boolean = false,
    val composeFont: String = "system-ui",
) {
    companion object {
        /** Unter diesem Schlüssel liegen sie bei den Dokumenten des Servers. */
        const val KEY = "settings"

        fun of(json: String?): ServerSettings =
            json?.let { runCatching { ServerJson.decodeFromString(serializer(), it) }.getOrNull() } ?: ServerSettings()
    }
}
