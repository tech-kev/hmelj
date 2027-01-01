package com.hmelj.app.sync

import com.hmelj.app.data.compose.DraftAnswer
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.MailRequest
import com.hmelj.app.data.compose.MissingFile
import com.hmelj.app.data.compose.OriginalRef
import com.hmelj.app.data.compose.PlainBody
import com.hmelj.app.data.compose.SendAnswer
import com.hmelj.app.data.compose.SendsAnswer
import com.hmelj.app.data.compose.WireDraftState
import com.hmelj.app.data.compose.WireSend
import com.hmelj.app.data.compose.dirty
import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.db.RecallStage
import com.hmelj.app.data.mail.MailDetails
import com.hmelj.app.data.mail.MailText
import com.hmelj.app.data.net.ActionAnswer
import com.hmelj.app.data.net.ActionMail
import com.hmelj.app.data.net.ActionRequest
import com.hmelj.app.data.net.BodiesAnswer
import com.hmelj.app.data.net.BodiesRequest
import com.hmelj.app.data.net.ListPage
import com.hmelj.app.data.net.ServerClient
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.SessionInfo
import com.hmelj.app.data.net.encodePath
import com.hmelj.app.data.storage.DraftFiles
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

/** Was dem Nutzer einmal zu sagen ist. */
enum class MailNews {
    /** Zurückholen kam zu spät. */
    ALREADY_SENT,

    /** Ein Entwurf wurde auch anderswo verändert, es gibt jetzt zwei. */
    TWO_VERSIONS,

    /** Die eigene Mail hat schon ein anderes Gerät zurückgeholt. */
    RECALLED_ELSEWHERE,
}

/**
 * Bringt Geschriebenes zum Server: senden, zurückholen, Entwürfe sichern und löschen.
 *
 * Der Zustand steht am Entwurf selbst und nicht im Ausgang der Aktionen: Text, Empfänger und
 * Anhänge müssen bleiben, bis der Mailserver die Mail angenommen hat, und nicht nur bis hmelj
 * sie hat. Gesendet wird genau einmal, weil jeder Versuch denselben `sendKey` trägt und weil
 * nach einer unklaren Übergabe nur der Nutzer einen neuen Versuch beginnt.
 */
class MailSender(
    private val db: HmeljDatabase,
    private val drafts: Drafts,
    private val files: DraftFiles,
    private val client: () -> ServerClient?,
    private val loadBody: suspend (mailId: Long) -> LoadOutcome,
    private val loadFile: suspend (mailId: Long, position: Int) -> LoadOutcome,
    private val now: () -> Long = System::currentTimeMillis,
    private val pauses: LoginPauses = LoginPauses(now),
) : Drain {
    private val dao = db.drafts()
    private val running = Mutex()
    val recalls = Recalls(db, drafts, files, now)
    private val told = MutableSharedFlow<MailNews>(extraBufferCapacity = 8)
    val news: SharedFlow<MailNews> = told

    /** Beginn des letzten Durchgangs. Was davor fällig war und noch dasteht, ist offen im Editor oder leer und weckt niemanden. */
    private var lastRun = 0L

    /** Nicht einmal die Wartezeit ließ sich festhalten. Der Ausgang versucht es dann selbst in wachsenden Abständen. */
    private var unsaved = false

    /** Wann wieder etwas an der Reihe ist, in Millisekunden. */
    override suspend fun nextIn(): Long? = dao.nextDue(after = lastRun)?.let { (it - now()).coerceAtLeast(0) }

    /** Ein Durchgang durch alles, was ansteht. */
    override suspend fun drain(): DrainResult = running.withLock {
        lastRun = now()
        dao.requeueInterrupted()
        val touched = HashSet<String>()
        val before = dao.all()
        if (before.isEmpty() && dao.recalls().isEmpty()) return DrainResult(Drained.EMPTY, touched)
        val client = client()?.exact() ?: return DrainResult(Drained.SIGNED_OUT, touched)
        val state = try {
            unsaved = false
            for (row in recalls.due(RecallStage.ASKED)) alone(client, { recalls.rest(row, it) }) { recalls.fetch(client, row) }
            val apart = check(client, before, touched)
            // Erst was hinaus oder zurück soll, dann das Sichern. Was mehrmals nicht ging, kommt zuletzt.
            val order = before.sortedWith(compareBy({ it.attempts / TROUBLED }, { it.id })).map { it.id }
            for (saving in listOf(false, true)) for (id in order) {
                // Nach dem Nachsehen ist manches schon erledigt, deshalb jeden frisch lesen.
                val draft = dao.byId(id)?.takeIf { it.notBefore <= now() } ?: continue
                if (saving != (draft.state == DraftState.EDITING || draft.state == DraftState.DISCARDED)) continue
                alone(client, draft) {
                    when (draft.state) {
                        DraftState.WAITING -> send(client, draft, touched)
                        DraftState.RECALLING -> recall(client, draft)
                        DraftState.REPEATING -> repeat(client, draft)
                        DraftState.EDITING -> if (id !in drafts.open) save(client, draft, touched)
                        DraftState.DISCARDED -> discard(client, draft, touched)
                    }
                }
                // „Rückgängig“, während die Anfrage lief: sofort zurückholen, die Frist läuft.
                if (draft.state == DraftState.WAITING) dao.byId(id)?.takeIf { it.state == DraftState.RECALLING }?.let { back -> alone(client, back) { recall(client, back) } }
            }
            checkApart(client, apart, touched)
            for (row in recalls.due(RecallStage.KEPT)) alone(client, { recalls.rest(row, it) }) { recalls.confirm(client, row) }
            if (unsaved) Drained.OFFLINE else if (waiting()) Drained.LATER else Drained.EMPTY
        } catch (halt: Halt) {
            halt.state
        }
        DrainResult(state, touched)
    }

    /** Geht von selbst weiter, ohne dass der Nutzer etwas tut. */
    private suspend fun waiting() = recalls.waiting() || dao.all().any {
        when (it.state) {
            DraftState.WAITING, DraftState.RECALLING, DraftState.REPEATING, DraftState.ACCEPTED, DraftState.UNCLEAR, DraftState.DISCARDED -> true
            DraftState.EDITING -> it.id !in drafts.open && it.dirty && !drafts.isEmpty(it)
            else -> false
        }
    }

    /** Ob etwas so bald dran ist, dass auch ein Auftrag im Hintergrund darauf warten sollte. Eine geplante Mail verschickt der Server allein. */
    suspend fun urgent() = recalls.waiting() || dao.all().any {
        when (it.state) {
            DraftState.WAITING, DraftState.RECALLING, DraftState.REPEATING, DraftState.DISCARDED -> true
            DraftState.ACCEPTED -> it.sendAt == null && it.attempts < URGENT_CHECKS
            DraftState.EDITING -> it.id !in drafts.open && it.dirty && !drafts.isEmpty(it)
            else -> false
        }
    }

    /**
     * Eine Mail für sich: Was bei ihr schiefgeht, hält keine andere auf, gleich was es ist. Den ganzen
     * Durchgang beendet nur, was alle trifft, also keine Verbindung zu hmelj oder keine gültige Sitzung.
     */
    private suspend fun alone(client: ServerClient, later: suspend (Trouble) -> Unit, work: suspend () -> Unit) {
        val trouble = try {
            return work()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Halt) {
            throw e
        } catch (_: NoAnswer) {
            if (!reachable(client)) throw Halt(Drained.OFFLINE)
            Trouble(DraftError.NO_ANSWER)
        } catch (e: Refused) {
            e.trouble
        } catch (e: Exception) {
            Trouble.of(e)
        } catch (e: VirtualMachineError) {
            // Auch ein zu großer Anhang: Die App soll daran nicht bei jedem Start enden.
            Trouble.of(e)
        }
        try {
            later(trouble)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            unsaved = true
        }
    }

    private suspend fun alone(client: ServerClient, draft: DraftEntity, work: suspend () -> Unit) = alone(client, { rest(draft, it) }, work)

    /** Lag es an dieser einen Mail oder an der Verbindung? Das zeigt eine kleine Anfrage, die immer geht. */
    private suspend fun reachable(client: ServerClient) = client.get("api/session", SessionInfo.serializer()).let { it is ServerResult.Success && it.value.loggedIn != null || it is ServerResult.Rejected }

    /** [draft], wie sie vor dem Versuch war. */
    private suspend fun rest(draft: DraftEntity, trouble: Trouble) {
        val shown = trouble.takeIf { it.urgent || draft.attempts + 1 >= TROUBLED }
        dao.rest(draft.id, draft.state, now() + pause(draft.attempts), draft.attempts + 1, shown?.error, shown?.text)
    }

    // Nachsehen, was aus angenommenen Mails wurde

    /** Fragt nach vielen auf einmal. @return Mails, nach denen einzeln zu fragen ist, weil es zusammen nicht ging */
    private suspend fun check(client: ServerClient, all: List<DraftEntity>, touched: MutableSet<String>): List<DraftEntity> {
        val due = all.filter { it.notBefore <= now() && (it.state == DraftState.ACCEPTED || it.state == DraftState.UNCLEAR) }
        val apart = ArrayList<DraftEntity>()
        for (part in due.chunked(MOST_KEYS)) alone(client, { apart += part }) {
            val states = states(client, part)
            for (draft in part) states[draft.sendKey]?.let { send -> alone(client, draft) { settle(draft, send, touched) } } ?: apart.add(draft)
        }
        return apart
    }

    /** Zuletzt, damit Ausgehendes nicht wartet. Nach einigen Fehlschlägen ist es nicht mehr die einzelne Mail, dann warten die übrigen. */
    private suspend fun checkApart(client: ServerClient, apart: List<DraftEntity>, touched: MutableSet<String>) {
        var failures = 0
        for (draft in apart.sortedBy { it.attempts }) {
            if (failures >= TROUBLED) dao.rest(draft.id, draft.state, now() + pause(draft.attempts), draft.attempts, null, null)
            else alone(client, { failures++; rest(draft, it) }) { settle(draft, stateOf(client, draft), touched) }
        }
    }

    private suspend fun states(client: ServerClient, part: List<DraftEntity>): Map<String, WireSend> =
        when (val result = client.get("api/sends?keys=${part.joinToString(",") { it.sendKey }}", SendsAnswer.serializer())) {
            is ServerResult.Success -> result.value.sends.associateBy { it.sendKey }
            is ServerResult.Failure -> noAnswer(result)
        }

    private suspend fun stateOf(client: ServerClient, draft: DraftEntity): WireSend = states(client, listOf(draft))[draft.sendKey] ?: throw Refused(Trouble(DraftError.TROUBLE))

    /** Übernimmt, was der Server zu dieser Mail sagt. */
    private suspend fun settle(draft: DraftEntity, send: WireSend, touched: MutableSet<String>? = null) {
        when (send.state) {
            "accepted", "sending" -> {
                // Beim Nachsehen zählt `attempts` mit, damit die Abstände wachsen.
                val checks = if (draft.state == DraftState.ACCEPTED) draft.attempts + 1 else 0
                val due = (send.sendAt ?: 0) + FAST_MS
                dao.accepted(draft.id, send.id, send.scheduled, send.sendAt, maxOf(due.coerceAtMost(now() + LONGEST_MS), now() + (FAST_MS shl checks.coerceAtMost(5))), send.error, checks)
                touched?.add(draft.accountId)
            }
            "sent" -> {
                touched?.add(draft.accountId)
                if (send.rejected.isEmpty()) drafts.delete(draft.id)
                else dao.setState(draft.id, DraftState.PARTLY, text = send.rejected.joinToString(", "))
            }
            "failed" -> {
                touched?.add(draft.accountId)
                val kept = send.draft?.takeIf { send.keptIn == "drafts" && it.uid != null && it.uid != JsonNull }
                if (kept != null) dao.keptInDrafts(draft.id, kept.account, kept.folder, kept.uid!!.content)
                dao.setState(draft.id, DraftState.FAILED, DraftError.MAIL_SERVER, send.error, sendId = send.id.takeIf { send.keptIn == "scheduled" })
            }
            // Bei Exchange, Microsoft und JMAP findet der Server sie manchmal noch in „Gesendet“.
            "unclear" -> dao.setState(draft.id, DraftState.UNCLEAR, DraftError.MAIL_SERVER, send.error, notBefore = now() + SLOW_MS, sendId = send.id)
            // Am Desktop zurückgenommen. Dort ist sie offen oder liegt in den Entwürfen, hier bleibt der Text als Entwurf.
            "cancelled" -> dao.editAgain(draft.id, UUID.randomUUID().toString(), now())
            // Der Server weiß nichts mehr davon: sein Bestand ist neu, oder es ist über 90 Tage her. Ob sie hinausging, weiß niemand.
            else -> dao.setState(draft.id, DraftState.UNCLEAR, DraftError.EXPIRED, notBefore = now() + LONGEST_MS)
        }
    }

    // Senden

    private suspend fun send(client: ServerClient, first: DraftEntity, touched: MutableSet<String>) {
        // So lange merkt sich der Server den Schlüssel. Danach könnte er eine angenommene Mail nicht mehr erkennen.
        if (first.handed && now() - (first.queuedAt ?: 0) > KEY_LIFE_MS) return dao.setState(first.id, DraftState.FAILED, DraftError.EXPIRED)
        pauses.of(first.accountId)?.let { if (first.error == LoginPauses.CODE) return dao.postpone(first.id, it, first.handed, first.error) }
        forgetGone(first)
        // Eine Fassung, deren Antwort ausblieb, bliebe sonst für immer bei den Entwürfen liegen.
        // Lässt sie sich gerade nicht finden, geht die Mail trotzdem hinaus.
        if (first.uploadMark != null) alone(client, { }) { previous(client, first, quiet = true) }
        var tries = 0
        while (true) {
            val draft = dao.byId(first.id) ?: return
            val body = try {
                request(draft, sending = true)
            } catch (missing: MissingFile) {
                // Ein früherer Versuch kann angekommen sein, dann braucht es die Datei nicht mehr.
                val sent = if (draft.handed) stateOf(client, draft).takeIf { it.state != "unknown" } else null
                if (sent != null) return settle(draft, sent, touched)
                return dao.setState(draft.id, DraftState.FAILED, DraftError.FILE_MISSING, missing.attachment?.name)
            }
            // Ab jetzt kann sie beim Server ankommen, auch wenn Android die App im nächsten Moment beendet.
            if (dao.begin(draft.id) == 0 && dao.byId(draft.id)?.state != DraftState.RUNNING) return
            when (val result = client.postMail("api/send", body, SendAnswer.serializer())) {
                is ServerResult.Success -> {
                    touched += draft.accountId
                    // Zurückgenommen: Was daraus wurde, klärt gleich das Zurückholen selbst.
                    if (dao.byId(draft.id)?.state == DraftState.RECALLING) return
                    val send = result.value.send
                    // Ohne diese Angabe ist der Server zu alt für `sendKey`. Dann hilft nur nachsehen.
                    if (send == null) dao.accepted(draft.id, null, draft.sendAt != null, draft.sendAt, now() + FAST_MS, null, 0)
                    else settle(draft, send, touched)
                    return
                }
                is ServerResult.Rejected -> if (!rejected(draft, result) || tries++ > MOST_FILES) return
                is ServerResult.Failure -> {
                    // Mitten in der Anfrage abgebrochen, eine halbe nimmt der Server nicht an.
                    val unreadable = body.unreadable
                    if (unreadable != null && !draft.handed) return fail(draft, DraftError.FILE_MISSING, unreadable)
                    // Ging nichts hinaus, lässt sich die Mail ohne Nachfrage wieder öffnen.
                    dao.postpone(draft.id, 0, draft.handed || body.started)
                    noAnswer(result)
                }
            }
        }
    }

    /** Wahr, wenn es mit einer eigenen Kopie statt des Verweises gleich noch einmal geht. */
    private suspend fun rejected(draft: DraftEntity, result: ServerResult.Rejected): Boolean {
        fun said(name: String) = (result.details[name] as? JsonPrimitive)?.contentOrNull
        val file = said("attachment")?.toIntOrNull()?.let { dao.attachments(draft.id).getOrNull(it) }
        // Abgelehnt heißt: nicht angenommen, der Schlüssel ist noch frei. Das gilt nicht für frühere Versuche ohne Antwort.
        val handed = draft.handed
        when {
            result.code == LoginPauses.CODE -> {
                // Gemeint ist das Konto, aus dem der Anhang kommt.
                val account = file?.let { drafts.currentRef(it)?.account } ?: draft.accountId
                pauses.note(account, result)
                dao.postpone(draft.id, pauses.of(account) ?: (now() + SLOW_MS), handed, LoginPauses.CODE)
            }
            result.status >= 500 || result.status == 429 || (result.status == 404 && result.code == null) -> {
                // Ein Fehler 500 ohne `code` sagt nicht, ob er sie vorher angenommen hat.
                val maybe = handed || result.status >= 500 && result.code == null
                val troubled = draft.attempts + 1 >= TROUBLED
                dao.postpone(draft.id, now() + pause(draft.attempts), maybe, if (troubled) DraftError.TROUBLE else result.code, said("error").takeIf { troubled })
            }
            file != null && (result.status == 410 || result.status == 404) -> {
                if (takeCopy(draft.id, file)) return true
                fail(draft, DraftError.ATTACHMENT_GONE, file.name)
            }
            result.status == 413 -> fail(draft, DraftError.TOO_BIG)
            result.status == 409 && result.details["draftFate"] is JsonObject -> {
                val fate = result.details.getValue("draftFate") as JsonObject
                val state = fate["state"]?.jsonPrimitive?.contentOrNull
                // Woanders schon geplant: Sie geht hinaus. Ein zweites Mal sendet die App sie auch auf Wunsch nicht.
                fail(draft, DraftError.FATE, state, fate["token"]?.toString().takeIf { state == "sent" || state == "discarded" })
            }
            result.code == "account-gone" -> fail(draft, DraftError.ACCOUNT_GONE)
            else -> fail(draft, DraftError.REFUSED, said("error"))
        }
        return false
    }

    private suspend fun fail(draft: DraftEntity, error: String, text: String? = null, resend: String? = null) {
        // Inzwischen zurückgenommen: Dann ist sie einfach wieder ein Entwurf.
        if (dao.byId(draft.id)?.state == DraftState.RECALLING) return
        dao.setState(draft.id, DraftState.FAILED, error, text, resend = resend)
    }

    /** Die Quelle ist weg, aber die Datei liegt auf dem Handy. */
    private suspend fun takeCopy(draftId: Long, file: DraftAttachmentEntity): Boolean {
        val mailId = file.sourceMailId ?: return false
        val position = file.sourcePosition ?: return false
        val stored = db.mails().attachment(mailId, position)?.storedPath?.let(::File)?.takeIf { it.exists() } ?: return false
        val copy = try {
            stored.inputStream().use { files.store(it, file.name, file.mimeType) } as? DraftFiles.Outcome.Done
        } catch (_: IOException) {
            null
        } ?: return false
        dao.ownCopy(draftId, file.position, copy.file.path, copy.file.size)
        return true
    }

    private suspend fun request(draft: DraftEntity, sending: Boolean): MailRequest {
        val html = drafts.html(draft)
        val attached = dao.attachments(draft.id)
        // Was nicht mehr dabei ist und niemand entfernt hat, darf nicht still fehlen.
        if (attached.size < draft.fileCount) throw MissingFile(null)
        val parts = attached.map { file ->
            when {
                file.storedPath != null -> File(file.storedPath).takeIf { it.exists() }?.let { MailRequest.Part.Own(it, file.name, file.mimeType, file.contentId) } ?: throw MissingFile(file)
                else -> MailRequest.Part.Reference(drafts.currentRef(file) ?: throw MissingFile(file), file.name, file.mimeType, file.contentId)
            }
        }
        val kind = if (draft.serverUid == null || draft.serverAccountId == null) null else db.accounts().byId(draft.serverAccountId)?.kind ?: AccountKind.IMAP
        val fields = MailRequest.fields(
            "identityId" to draft.identityId, "fromAddress" to draft.fromAddress, "fromName" to draft.fromName,
            "to" to draft.recipientsTo, "cc" to draft.recipientsCc, "bcc" to draft.recipientsBcc, "subject" to draft.subject,
            "html" to html, "text" to PlainBody.of(html), "inReplyTo" to draft.inReplyTo, "references" to draft.referenceIds,
            "priority" to draft.priority.takeIf { it != "normal" }, "readReceipt" to true.takeIf { draft.requestReceipt }, "draftId" to draft.serverDraftId,
            "original" to drafts.currentOriginal(draft)?.let { ServerJson.encodeToJsonElement(OriginalRef.serializer(), it) as JsonObject },
            "previousUid" to draft.serverUid?.let { uidForServer(it, requireNotNull(kind)) }, "previousUidv" to draft.serverUidv, "previousAccountId" to draft.serverAccountId,
            "followUpDays" to draft.followUpDays.takeIf { sending }, "sendAt" to draft.sendAt.takeIf { sending }, "sendKey" to draft.sendKey.takeIf { sending },
            "resend" to draft.resend?.takeIf { sending }?.let { ServerJson.parseToJsonElement(it) as? JsonPrimitive },
            "prefilledRecipients" to draft.prefilled?.takeIf { sending }?.let { ServerJson.parseToJsonElement(it) },
        )
        return MailRequest(fields, parts)
    }

    // Zurückholen und wiederholen

    /** Erst fragen, dann zurücknehmen: Ohne Antwort weiß die App nicht, ob und unter welcher Kennung die Mail angekommen ist. */
    private suspend fun recall(client: ServerClient, draft: DraftEntity) {
        dao.recallOf(draft.id)?.let { return takeBack(client, draft, it) }
        val send = stateOf(client, draft)
        when (send.state) {
            "unknown", "cancelled" -> back(draft)
            "sent" -> tooLate(draft, send)
            "sending" -> dao.checkAgain(draft.id, now() + FAST_MS)
            else -> {
                if (send.state == "failed" && send.keptIn != "scheduled") {
                    settle(draft, send)
                    return back(dao.byId(draft.id) ?: return)
                }
                val id = send.id ?: return dao.checkAgain(draft.id, now() + FAST_MS)
                val row = RecallEntity(UUID.randomUUID().toString(), id, draft.id, createdAt = now())
                dao.putRecall(row)
                takeBack(client, draft, row)
            }
        }
    }

    /** Ab hier hält der Server sie zurück, auch wenn seine Antwort verloren geht. Text und Anhänge sind noch auf dem Handy. */
    private suspend fun takeBack(client: ServerClient, draft: DraftEntity, row: RecallEntity) {
        when (val result = recalls.askOwn(client, row)) {
            // Unlesbar: Mit demselben Schlüssel gibt der Server sie noch einmal her.
            is ServerResult.Success -> back(draft, row.key, result.value ?: throw Refused(Trouble(DraftError.TROUBLE)))
            is ServerResult.Rejected -> {
                if (result.status == 409) return dao.checkAgain(draft.id, now() + FAST_MS)
                if (result.status != 404) noAnswer(result)
                // Schon fort, und hier steht, wohin.
                val send = stateOf(client, draft)
                val gone = result.code == Recalls.GONE
                when (send.state) {
                    "sent" -> tooLate(draft, send)
                    "cancelled" -> {
                        back(draft)
                        if (gone && !draft.discard) told.emit(MailNews.RECALLED_ELSEWHERE)
                    }
                    // Angenommen hatte er sie. Was daraus wurde, weiß er nicht mehr.
                    "unknown" -> back(draft, maybeSent = true)
                    "failed" -> if (send.keptIn == "scheduled") return dao.checkAgain(draft.id, now() + FAST_MS) else {
                        settle(draft, send)
                        back(dao.byId(draft.id) ?: return)
                    }
                    else -> return dao.checkAgain(draft.id, now() + FAST_MS)
                }
                dao.recallDone(row.key)
            }
            is ServerResult.Failure -> noAnswer(result)
        }
    }

    private suspend fun back(draft: DraftEntity, key: String? = null, maybeSent: Boolean = false) =
        dao.recalled(draft, key, UUID.randomUUID().toString(), UUID.randomUUID().toString(), now(), maybeSent)

    private suspend fun tooLate(draft: DraftEntity, send: WireSend) {
        settle(draft, send)
        if (!draft.discard) told.emit(MailNews.ALREADY_SENT)
    }

    private suspend fun repeat(client: ServerClient, draft: DraftEntity) {
        val send = stateOf(client, draft)
        // Kam schon ein Versuch an und ist sie wieder unklar, kann sie jetzt zweimal hinausgegangen sein. Dann entscheidet wieder der Nutzer.
        if (send.state !in listOf("unclear", "failed") || draft.handed || send.id == null) return settle(draft, send)
        dao.setHanded(draft.id, true)
        when (val result = client.patch("api/scheduled/${encodePath(send.id)}", JsonObject(mapOf("sendAt" to JsonPrimitive(now()))), JsonElement.serializer())) {
            is ServerResult.Success -> dao.accepted(draft.id, send.id, false, null, now() + FAST_MS, null, 0)
            is ServerResult.Failure -> noAnswer(result)
        }
    }

    // Entwürfe am Server

    /** Das Konto der alten Fassung gibt es nicht mehr, und sie damit auch nicht. */
    private suspend fun forgetGone(draft: DraftEntity) {
        if (draft.serverAccountId != null && db.accounts().byId(draft.serverAccountId) == null) dao.forgetUpload(draft.id)
    }

    private suspend fun save(client: ServerClient, first: DraftEntity, touched: MutableSet<String>) {
        forgetGone(first)
        var draft = dao.byId(first.id) ?: return
        if (!draft.dirty) return settled(client, draft)
        if (drafts.isEmpty(draft)) return
        // Sein Konto gibt es nicht mehr. Er bleibt auf dem Handy, bis der Nutzer einen Absender wählt.
        if (db.accounts().byId(draft.accountId) == null) return dao.uploadLater(draft.id, now() + LONGEST_MS)
        if (pauses.of(draft.accountId) != null) return dao.uploadLater(draft.id, pauses.of(draft.accountId) ?: 0)
        if (!ownFiles(draft)) return dao.uploadLater(draft.id, now() + pause(draft.attempts))
        draft = previous(client, draft) ?: return dao.uploadLater(draft.id, now() + pause(draft.attempts))
        val mark = markOf(draft.subject, drafts.html(draft))
        if (draft.id in drafts.open || dao.beginUpload(draft.id, mark) == 0) return
        val body = try {
            request(draft, sending = false)
        } catch (_: MissingFile) {
            // Auf dem Handy bleibt er vollständig lesbar, beim Senden fällt die Datei auf.
            return dao.uploadLater(draft.id, now() + LONGEST_MS)
        }
        when (val result = client.postMail("api/drafts?account=${encodePath(draft.accountId)}", body, DraftAnswer.serializer())) {
            is ServerResult.Success -> {
                val uid = result.value.uid?.takeIf { it != JsonNull }?.content
                val folder = draftsFolder(client, draft.accountId)
                if (uid == null || folder == null) dao.uploadLater(draft.id, now() + LONGEST_MS)
                else dao.uploaded(draft.id, draft.accountId, folder, uid, result.value.uidv, draft.updatedAt)
                touched += draft.accountId
            }
            is ServerResult.Rejected -> {
                pauses.note(draft.accountId, result)
                val gone = (result.details["attachment"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()?.let { dao.attachments(draft.id).getOrNull(it) }
                val again = gone != null && (result.status == 410 || result.status == 404) && takeCopy(draft.id, gone)
                val reason = (result.details["error"] as? JsonPrimitive)?.contentOrNull
                // Erst nach einigen Versuchen sagen, was nicht geht. Vorher ist es vielleicht nur ein Schluckauf.
                val error = DraftError.TROUBLE.takeIf { draft.attempts + 1 >= TROUBLED }
                dao.uploadLater(draft.id, now() + if (again) 0 else if (result.status in 400..499 && result.status != 429) LONGEST_MS else pause(draft.attempts), error, reason.takeIf { error != null })
            }
            is ServerResult.Failure -> {
                if (!body.started) dao.forgetMark(draft.id)
                if (body.unreadable != null) return dao.uploadLater(draft.id, now() + LONGEST_MS)
                noAnswer(result)
            }
        }
    }

    /**
     * Ersetzt wird nur die Fassung, aus der diese hier entstand. Gibt es sie nicht mehr, hat
     * jemand den Entwurf woanders gespeichert: Dann bleiben beide. Oder die Antwort auf das
     * letzte Speichern kam nicht an, dann ist die neue Fassung die eigene.
     * @return der Entwurf mit der Fassung, die zu ersetzen ist. Null: gerade nicht festzustellen.
     */
    private suspend fun previous(client: ServerClient, draft: DraftEntity, quiet: Boolean = false): DraftEntity? {
        if (draft.serverUid != null) {
            val account = requireNotNull(draft.serverAccountId)
            when (val seen = look(client, account, requireNotNull(draft.serverFolder), listOf(draft.serverUid), draft.serverUidv)) {
                null -> return null
                else -> if (draft.serverUid !in seen.gone) return draft
            }
        }
        val own = draft.uploadMark?.let { mark ->
            val account = draft.serverAccountId ?: draft.accountId
            val folder = draft.serverFolder ?: draftsFolder(client, account) ?: return null
            val page = when (val result = client.get("api/messages/${encodePath(folder)}?account=${encodePath(account)}", ListPage.serializer())) {
                is ServerResult.Success -> result.value.messages.mapNotNull { it.uid?.content }.take(NEWEST)
                is ServerResult.Rejected -> return null
                is ServerResult.Failure -> noAnswer(result)
            }
            if (page.isEmpty()) null else (look(client, account, folder, page, null) ?: return null).found.entries.firstOrNull { (_, mail) ->
                mail.draftId == draft.serverDraftId && mail.mark == mark
            }?.let { Triple(account, folder, it.key) }
        }
        if (own != null) {
            dao.adopt(draft.id, own.first, own.second, own.third)
            return dao.byId(draft.id)
        }
        if (draft.serverUid != null && !quiet) told.emit(MailNews.TWO_VERSIONS)
        dao.forgetUpload(draft.id)
        return dao.byId(draft.id)
    }

    private class Seen(val draftId: String?, val mark: String)
    private class Looked(val gone: Set<String>, val found: Map<String, Seen>)

    private suspend fun look(client: ServerClient, account: String, folder: String, uids: List<String>, uidv: String?): Looked? {
        val kind = db.accounts().byId(account)?.kind ?: AccountKind.IMAP
        val request = BodiesRequest(uids.map { uidForServer(it, kind) }, whole = true, uidv = uidv)
        return when (val result = client.post("api/messages/${encodePath(folder)}/bodies?account=${encodePath(account)}", request, BodiesRequest.serializer(), BodiesAnswer.serializer())) {
            is ServerResult.Success -> Looked(
                result.value.gone.mapTo(HashSet()) { it.content },
                result.value.messages.associate { mail ->
                    fun text(name: String) = (mail[name] as? JsonPrimitive)?.contentOrNull
                    text("uid").orEmpty() to Seen(MailDetails.parse(mail.toString()).draftId, markOf(text("subject").orEmpty(), text("html").orEmpty()))
                },
            )
            // Neu nummeriert: Die alte Nummer sagt nichts mehr.
            is ServerResult.Rejected -> if (result.status == 409) Looked(uids.toSet(), emptyMap()) else null.also { pauses.note(account, result) }
            is ServerResult.Failure -> noAnswer(result)
        }
    }

    /** Der Inhalt ohne alles, was der Server beim Ablegen umschreibt. */
    private fun markOf(subject: String, html: String) = (subject.trim() + "\n" + MailText.of(html)).hashCode().toString()

    /** Anhänge, die nur in der alten Fassung liegen, verschwinden mit ihr. Vorher kommen sie aufs Handy. */
    private suspend fun ownFiles(draft: DraftEntity): Boolean {
        for (file in dao.attachments(draft.id).filter { it.fromDraft && it.storedPath == null }) {
            val mailId = file.sourceMailId ?: return true
            if (loadFile(mailId, file.sourcePosition ?: 0) != LoadOutcome.DONE || !takeCopy(draft.id, file)) return false
        }
        return true
    }

    /** Gesichert und nicht mehr offen. Sobald die Fassung vom Server samt Text auf dem Handy liegt, genügt sie. */
    private suspend fun settled(client: ServerClient, draft: DraftEntity) {
        val uid = draft.serverUid ?: return run { if (now() - draft.updatedAt > FORGET_MS && !drafts.held(draft.id)) drafts.delete(draft.id) }
        val mailId = db.mails().idAt(requireNotNull(draft.serverAccountId), requireNotNull(draft.serverFolder), uid)
        when {
            mailId != null -> {
                if (!drafts.held(draft.id) && loadBody(mailId) == LoadOutcome.DONE && db.mails().byId(mailId)?.bodyState == BodyState.STORED && !drafts.held(draft.id)) drafts.delete(draft.id)
                else dao.uploadLater(draft.id, now() + SLOW_MS)
            }
            // Taucht sie lange nicht auf, hat sie vielleicht jemand woanders weiterbearbeitet oder gelöscht.
            now() - draft.updatedAt > FORGET_MS && !drafts.held(draft.id) -> {
                val seen = look(client, draft.serverAccountId, draft.serverFolder, listOf(uid), draft.serverUidv)
                if (seen != null && uid in seen.gone) drafts.delete(draft.id) else dao.uploadLater(draft.id, now() + LONGEST_MS)
            }
            else -> dao.uploadLater(draft.id, now() + SLOW_MS)
        }
    }

    private suspend fun discard(client: ServerClient, draft: DraftEntity, touched: MutableSet<String>) {
        // Eine Fassung, deren Antwort ausblieb, gehört auch weg.
        val last = if (draft.uploadMark == null) draft else previous(client, draft, quiet = true) ?: return dao.uploadLater(draft.id, now() + pause(draft.attempts))
        val uid = last.serverUid ?: return drafts.delete(draft.id)
        val account = requireNotNull(last.serverAccountId)
        val kind = db.accounts().byId(account)?.kind ?: return drafts.delete(draft.id)
        val mail = ActionMail(last.serverFolder, uidForServer(uid, kind), last.serverUidv)
        val request = ActionRequest(id = draft.sendKey, kind = "delete", at = draft.notBefore.coerceAtMost(now()), mails = listOf(mail))
        when (val result = client.post("api/actions?account=${encodePath(account)}", request, ActionRequest.serializer(), ActionAnswer.serializer())) {
            is ServerResult.Success -> {
                drafts.delete(draft.id)
                touched += account
            }
            is ServerResult.Rejected -> {
                pauses.note(account, result)
                if (result.status in 400..499 && result.status != 429 && (result.status != 404 || result.code != null)) drafts.delete(draft.id)
                else dao.uploadLater(draft.id, now() + pause(draft.attempts))
            }
            is ServerResult.Failure -> noAnswer(result)
        }
    }

    private suspend fun draftsFolder(client: ServerClient, accountId: String): String? =
        db.folders().ofAccount(accountId).firstOrNull { it.role == FolderRole.DRAFTS }?.path
            ?: (client.get("api/draft-state", WireDraftState.serializer()) as? ServerResult.Success)?.value?.counts?.get(accountId)?.folder?.ifEmpty { null }

    private fun pause(attempts: Int) = (FIRST_PAUSE_MS shl attempts.coerceIn(0, 8)).coerceAtMost(LONGEST_MS)

    private companion object {
        const val MOST_KEYS = 50
        const val MOST_FILES = 100
        const val NEWEST = 10
        const val URGENT_CHECKS = 6

        /** So viele Versuche, bis etwas als gestört gilt: Dann steht der Grund da, und anderes geht vor. */
        const val TROUBLED = 3

        /** Kurz nach der Frist ist sie gewöhnlich draußen. */
        const val FAST_MS = 1_500L
        const val FIRST_PAUSE_MS = 5_000L
        const val SLOW_MS = 60_000L
        const val LONGEST_MS = 900_000L
        const val FORGET_MS = 86_400_000L

        /** Der Server vergisst nach 90 Tagen, die App hört vorher auf. */
        const val KEY_LIFE_MS = 80L * 86_400_000
    }
}
