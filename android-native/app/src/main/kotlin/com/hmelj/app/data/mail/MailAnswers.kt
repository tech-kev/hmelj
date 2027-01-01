package com.hmelj.app.data.mail

import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.encodePath
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/**
 * Was eine Mail von ihrem Empfänger will: auf eine Einladung antworten, das Lesen bestätigen, einen
 * Newsletter abbestellen. Nichts davon geschieht von selbst, und nichts davon geht ohne Verbindung.
 *
 * Der Server kennt für diese Anfragen keinen Schlüssel, an dem er eine Wiederholung erkennt. Deshalb
 * wiederholt die App sie nie von allein. Sie merkt sich vorher an der Mail, dass etwas unterwegs ist.
 * Reißt die Verbindung ab, fragt sie den Server nach dem Stand der Mail: Dort steht, ob es ankam.
 */
class MailAnswers(private val db: HmeljDatabase, private val client: () -> ServerClient?, private val sync: suspend (accountId: String) -> Unit, private val now: () -> Long = System::currentTimeMillis) {
    enum class Outcome {
        DONE, NEEDS_CONNECTION, REFUSED,

        /** Abgerissen, und der Server weiß (noch) nichts davon. Vielleicht arbeitet er noch daran. */
        UNCLEAR,

        /** Die Mail gibt es am Server nicht mehr. */
        GONE,
    }

    /** @param answer Die Antwort des Servers, leer wenn nur das Nachsehen ergab, dass es geklappt hat. */
    class Result(val outcome: Outcome, val answer: JsonObject = JsonObject(emptyMap())) {
        fun text(name: String): String? = (answer[name] as? JsonPrimitive)?.contentOrNull
        fun flag(name: String): Boolean? = (answer[name] as? JsonPrimitive)?.booleanOrNull

        /** Was mit dem Kalender geschah. */
        val filed: String? get() = ((answer["filed"] as? JsonObject)?.get("did") as? JsonPrimitive)?.contentOrNull
    }

    // Zweimal schnell getippt ist einmal gemeint.
    private val turns = Mutex()

    suspend fun invitation(mailId: Long, answer: InviteAnswer, comment: String = "", tell: Boolean = true): Result = act(
        mailId, INVITATION, "invitation", JsonObject(mapOf("action" to JsonPrimitive(answer.action), "comment" to JsonPrimitive(comment), "sendResponse" to JsonPrimitive(tell))),
        isDone = { details, since -> details.invited?.answered?.let { it.action == answer.action && it.at >= since - CLOCKS_MS } == true },
    ) { mapOf("invitation" to (it["invitation"] ?: JsonNull)) }

    /** Der Knopf für eine Änderung im Kalender, die nicht von selbst geschah. Ein zweites Mal ändert sie nichts. */
    suspend fun applyInvitation(mailId: Long): Result = act(mailId, CALENDAR, "invitation/apply", isDone = { details, _ -> details.invited?.calendar?.can == null }) { mapOf("invitation" to (it["invitation"] ?: JsonNull)) }

    suspend fun receipt(mailId: Long): Result = act(mailId, RECEIPT, "receipt", isDone = { details, _ -> details.receiptSent }) { mapOf("receiptSent" to JsonPrimitive(true)) }

    /** @param again Der Nutzer weiß, dass er schon abbestellt hat, und will es noch einmal versuchen. Ohne das gilt ein Newsletter, der schon abbestellt ist, als erledigt. */
    suspend fun unsubscribe(mailId: Long, again: Boolean = false): Result = act(mailId, NEWSLETTER, "unsubscribe", isDone = { details, since -> details.left?.let { !again || it.at >= since - CLOCKS_MS } == true }) { mapOf("unsubscribed" to JsonObject(it - "ok")) }

    private suspend fun act(
        mailId: Long, kind: String, path: String, body: JsonObject = JsonObject(emptyMap()), isDone: (MailDetails, since: Long) -> Boolean, changes: (JsonObject) -> Map<String, JsonElement>,
    ): Result = turns.withLock {
        val client = client() ?: return Result(Outcome.NEEDS_CONNECTION)
        val address = address(mailId) ?: return Result(Outcome.GONE)
        // Ein Versuch riss ab: erst nachsehen. Solange der Server noch daran arbeiten kann, gibt es keinen zweiten.
        val earlier = details(mailId).pending
        if (earlier != null) {
            look(mailId, ended = false)
            if (details(mailId).pending != null) return Result(Outcome.UNCLEAR)
        }
        val since = now()
        // Die Antwort von eben ist schon da, oder der abgerissene Versuch kam doch an. Das zweite Antippen meinte dieselbe.
        val asked = earlier?.takeIf { it.kind == kind }?.at ?: since
        if (body["comment"].let { it == null || it == JsonPrimitive("") } && body["sendResponse"] != JsonPrimitive(false) && isDone(details(mailId), asked)) return Result(Outcome.DONE)
        change(mailId) { it + ("pending" to ServerJson.encodeToJsonElement(PendingAnswer.serializer(), PendingAnswer(kind, since))) }
        // Ab hier zu Ende, auch wenn der Nutzer die Mail schließt: Die Antwort gehört an die Mail.
        withContext(NonCancellable) {
            when (val result = client.once("$address/$path?${account(mailId)}", body, JsonObject.serializer())) {
                is ServerResult.Success -> {
                    change(mailId) { it + changes(result.value) - "pending" }
                    if (Result(Outcome.DONE, result.value).flag("consumed") == true) syncOwner(mailId)
                    Result(Outcome.DONE, result.value)
                }
                // Der Server hat geantwortet und ist fertig. Ob vorher schon etwas hinausging, weiß nur sein Stand.
                is ServerResult.Rejected -> when (look(mailId, ended = true)) {
                    Outcome.GONE -> Result(Outcome.GONE)
                    else -> Result(if (isDone(details(mailId), since)) Outcome.DONE else Outcome.REFUSED)
                }
                ServerResult.SignedOut -> {
                    change(mailId) { it - "pending" }
                    Result(Outcome.NEEDS_CONNECTION)
                }
                ServerResult.Offline -> when (look(mailId, ended = false)) {
                    Outcome.GONE -> Result(Outcome.GONE)
                    else -> if (isDone(details(mailId), since)) Result(Outcome.DONE).also { change(mailId) { it - "pending" } } else Result(Outcome.UNCLEAR)
                }
            }
        }
    }

    /**
     * Holt den Stand vom Server: Vielleicht hat der Nutzer schon am Desktop geantwortet. Er klärt auch,
     * was aus einer abgerissenen Anfrage wurde, sobald der Server sicher nicht mehr daran arbeitet.
     */
    suspend fun refresh(mailId: Long): Outcome = turns.withLock { look(mailId, ended = false) }

    private suspend fun look(mailId: Long, ended: Boolean): Outcome {
        val client = client() ?: return Outcome.NEEDS_CONNECTION
        val address = address(mailId) ?: return Outcome.GONE
        return when (val result = client.get("$address?${account(mailId)}", JsonObject.serializer())) {
            is ServerResult.Success -> {
                val message = result.value
                change(mailId) { old ->
                    val sent = (message["flags"] as? JsonArray).orEmpty().any { (it as? JsonPrimitive)?.contentOrNull == RECEIPT_SENT }
                    val new = old + mapOf(
                        "invitation" to (message["invitation"] ?: JsonNull), "unsubscribed" to (message["unsubscribed"] ?: JsonNull),
                        // Manche Mailserver nehmen das Zeichen nicht an. Was die App selbst bestätigt hat, bleibt bestätigt.
                        "receiptSent" to JsonPrimitive(sent || (old["receiptSent"] as? JsonPrimitive)?.booleanOrNull == true),
                    )
                    val pending = MailDetails.parse(JsonObject(old).toString()).pending
                    if (pending == null || ended || now() - pending.at > WORKING_MS || settled(pending, MailDetails.parse(JsonObject(new).toString()))) new - "pending" else new
                }
                Outcome.DONE
            }
            is ServerResult.Rejected -> if (result.status == 410) Outcome.GONE.also { syncOwner(mailId) } else Outcome.REFUSED
            else -> Outcome.NEEDS_CONNECTION
        }
    }

    private fun settled(pending: PendingAnswer, now: MailDetails): Boolean = when (pending.kind) {
        INVITATION -> (now.invited?.answered?.at ?: 0) >= pending.at - CLOCKS_MS
        RECEIPT -> now.receiptSent
        NEWSLETTER -> (now.left?.at ?: 0) >= pending.at - CLOCKS_MS
        else -> true
    }

    private suspend fun details(mailId: Long) = MailDetails.parse(db.mails().body(mailId)?.details ?: "{}")

    private suspend fun change(mailId: Long, edit: (Map<String, JsonElement>) -> Map<String, JsonElement>) {
        val old = db.mails().body(mailId)?.details ?: return
        val new = JsonObject(edit(ServerJson.parseToJsonElement(old) as JsonObject)).toString()
        if (new != old) db.mails().setDetails(mailId, new)
    }

    private suspend fun place(mailId: Long) = db.mails().observePlaces(mailId).first().firstOrNull()
    private suspend fun address(mailId: Long): String? = place(mailId)?.let { "api/message/${encodePath(it.path)}/${encodePath(it.uid)}" }
    private suspend fun account(mailId: Long): String = "account=${encodePath(place(mailId)?.accountId.orEmpty())}"
    private suspend fun syncOwner(mailId: Long) = db.mails().byId(mailId)?.accountId?.let { sync(it) } ?: Unit

    companion object {
        /** Setzt jedes Mailprogramm, das eine Lesebestätigung verschickt hat (RFC 3503). */
        const val RECEIPT_SENT = "\$MDNSent"
        const val INVITATION = "einladung"
        const val CALENDAR = "kalender"
        const val RECEIPT = "bestaetigung"
        const val NEWSLETTER = "newsletter"

        /** So lange kann der Server nach einem Abriss noch am Verschicken sein. */
        private const val WORKING_MS = 120_000L

        /** So weit dürfen die Uhren von Handy und Server auseinandergehen. */
        private const val CLOCKS_MS = 30_000L
    }
}
