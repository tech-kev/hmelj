package com.hmelj.app.data.compose

import com.hmelj.app.data.db.AccountKind
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.BodyState
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftMode
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.FolderRows
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.db.BodyCodec
import com.hmelj.app.data.mail.MailDetails
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.data.net.WirePerson
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.sync.uidForServer
import com.hmelj.app.ui.editor.ComposeHtml
import com.hmelj.app.ui.editor.ComposeParts
import com.hmelj.app.ui.editor.RichHtml
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Collections
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Was beim Öffnen eines Entwurfs herauskam, der am Server liegt. */
sealed interface OpenedDraft {
    data class Ready(val id: Long) : OpenedDraft

    /** Er enthält Formatierung, die der Editor verlöre. Erst fragen. */
    data object WouldLose : OpenedDraft

    /** Sein Text ist noch nicht auf dem Handy. */
    data object NotLoaded : OpenedDraft

    /** Derselbe Entwurf ist gerade unterwegs oder gescheitert und steht im Postausgang. */
    data object InOutbox : OpenedDraft
    data object Gone : OpenedDraft
}

/**
 * Legt Entwürfe an und verwaltet sie. Der Bestand in der Datenbank ist immer der maßgebliche
 * Stand, der Editor zeigt ihn nur. Zum Server bringt ihn `MailSender`.
 */
class Drafts(
    private val db: HmeljDatabase,
    private val files: DraftFiles,
    private val now: () -> Long = System::currentTimeMillis,
    /** Alle mit einem eigenen Fenster, auch unter einer anderen Mail oder nachdem Android die App beendet hat. */
    private val windows: () -> Set<Long> = { emptySet() },
) {
    private val dao = db.drafts()

    /** Gerade im Editor. Solange geht keine Fassung zum Server, jedes Speichern dort legt eine neue an. */
    val open: MutableSet<Long> = Collections.synchronizedSet(HashSet())

    /** Ein Fenster zeigt ihn oder kehrt zu ihm zurück. Nur dieses darf seine Zeile löschen. */
    fun held(id: Long) = id in open || id in windows()

    suspend fun identities(): List<WireIdentity> = document(IDENTITIES, ListSerializer(WireIdentity.serializer())).orEmpty()
    suspend fun templates(): List<WireTemplate> = document(TEMPLATES, ListSerializer(WireTemplate.serializer())).orEmpty()
    suspend fun groups(): List<WireGroup> = document(GROUPS, ListSerializer(WireGroup.serializer())).orEmpty()
    suspend fun contacts(): List<WireContact> = document(CONTACTS, ListSerializer(WireContact.serializer())).orEmpty()
    suspend fun settings(): ServerSettings = ServerSettings.of(db.accounts().document(ServerSettings.KEY)?.json)
    suspend fun kinds(): Map<String, String> = db.accounts().everyone().associate { it.id to it.kind }

    private suspend fun <T> document(key: String, type: KSerializer<T>): T? =
        db.accounts().document(key)?.let { runCatching { ServerJson.decodeFromString(type, it.json) }.getOrNull() }

    /** Eine leere Mail. @param accountId null: vom üblichen Konto */
    suspend fun blank(accountId: String?, prefill: Prefill = Prefill()): Long {
        val account = accountId ?: db.accounts().all().firstOrNull()?.id.orEmpty()
        val body = if (prefill.text.isEmpty()) "" else prefill.text.split('\n').joinToString("") { line -> "<div>${escapeHtml(line.trimEnd('\r')).ifEmpty { "<br>" }}</div>" }
        val draft = signed(
            base(account, Identities.usual(identities(), account)?.let(::Sender), DraftMode.NEW).copy(
                recipientsTo = prefill.to, recipientsCc = prefill.cc, recipientsBcc = prefill.bcc, subject = prefill.subject, bodyHtml = body,
            ),
        )
        // Was eine andere App mitbringt, soll auch ohne einen eigenen Buchstaben nicht verschwinden.
        return dao.insert(if (prefill == Prefill()) draft else draft.copy(savedAt = null))
    }

    /** Alles, was eine Antwort oder Weiterleitung von ihrer Mail wissen muss. */
    data class Source(val mail: MailEntity, val details: MailDetails, val html: String?, val files: List<AttachmentEntity>)

    suspend fun source(mailId: Long): Source? {
        val mail = db.mails().byId(mailId) ?: return null
        val body = db.mails().body(mailId)
        return Source(
            mail, body?.let { MailDetails.parse(it.details) } ?: MailDetails(from = listOf(WirePerson(mail.fromName, mail.fromAddress))),
            body?.let { BodyCodec.unpack(it.html) }, db.mails().allAttachments(mailId),
        )
    }

    /** Wer bei „Allen antworten“ dazukäme. */
    suspend fun others(source: Source): List<String> {
        val mine = mine()
        return SendGuards.wouldAdd(
            source.details.to.mapNotNull { it.address }, source.details.cc.mapNotNull { it.address }, answerTo(source, mine).map { it.address }, mine,
        )
    }

    private suspend fun mine(): (String) -> Boolean {
        val all = identities()
        val kinds = kinds()
        val own = (all.map { it.email } + db.accounts().everyone().map { it.address }).mapTo(HashSet()) { it.trim().lowercase() }
        return { address -> address.trim().lowercase() in own || all.any { Identities.allows(it, address.trim(), kinds) } }
    }

    private fun answerTo(source: Source, mine: (String) -> Boolean): List<Recipient> {
        val from = source.details.replyTo.ifEmpty { source.details.from }.ifEmpty { listOf(WirePerson(source.mail.fromName, source.mail.fromAddress)) }
        val others = source.details.to.filter { !mine(it.address.orEmpty()) }
        // Wer an eine eigene Mail anknüpft, schreibt deren Empfängern und nicht sich selbst.
        val target = if (from.all { mine(it.address.orEmpty()) } && others.isNotEmpty()) others else from
        return target.map(Recipients::of).filter { it.address.isNotEmpty() }
    }

    suspend fun reply(source: Source, all: Boolean): Long {
        val mine = mine()
        val to = answerTo(source, mine)
        val cc = if (!all) emptyList() else {
            val added = others(source).toSet()
            (source.details.to + source.details.cc).map(Recipients::of).filter { it.address.lowercase() in added }.distinctBy { it.address.lowercase() }
        }
        val settings = settings()
        val messageId = source.details.messageId ?: source.mail.messageId?.let { "<$it>" }
        val toLine = Recipients.format(to)
        val ccLine = Recipients.format(cc)
        val subject = source.mail.subjectOriginal ?: source.mail.subject
        val draft = base(source.mail.accountId, senderFor(source), if (all) DraftMode.REPLY_ALL else DraftMode.REPLY).copy(
            sourceMailId = source.mail.id, original = original(source.mail, "reply"),
            inReplyTo = messageId, referenceIds = (referencesOf(source.details.references) + listOfNotNull(messageId)).distinct().joinToString(" ").ifEmpty { null },
            recipientsTo = toLine, recipientsCc = ccLine, prefilled = ServerJson.encodeToString(STRINGS, listOf(toLine, ccLine).filter { it.isNotEmpty() }),
            subject = if (REPLIED.containsMatchIn(subject)) subject else "Re: $subject",
            quoteHtml = if (settings.replyQuotePosition == "none") null else quote(source, ""), quoteAbove = settings.replyQuotePosition == "above",
        )
        return dao.insert(signed(draft), if (draft.quoteHtml == null) emptyList() else inlineOf(source, draft.quoteHtml))
    }

    suspend fun forward(source: Source): Long {
        val subject = source.mail.subjectOriginal ?: source.mail.subject
        val quote = quote(source, "<div>---------- Weitergeleitete Nachricht ----------</div>")
        val draft = base(source.mail.accountId, senderFor(source), DraftMode.FORWARD).copy(
            sourceMailId = source.mail.id, original = original(source.mail, "forward"), subject = if (FORWARDED.containsMatchIn(subject)) subject else "Fwd: $subject", quoteHtml = quote,
        )
        val kept = source.files.filter { !it.inline }.map { referTo(source.mail, it) }
        return dao.insert(signed(draft), kept + inlineOf(source, quote.orEmpty()))
    }

    /** Bilder, die im Zitat stehen. Ohne sie zeigte es beim Empfänger nur Lücken. */
    private suspend fun inlineOf(source: Source, quote: String): List<DraftAttachmentEntity> =
        source.files.filter { it.inline && it.contentId != null && "cid:${it.contentId}" in quote }.map { referTo(source.mail, it).copy(contentId = it.contentId) }

    private suspend fun referTo(mail: MailEntity, file: AttachmentEntity) = DraftAttachmentEntity(
        0, 0, file.name, file.mimeType, file.size, sourceMailId = mail.id, sourcePosition = file.position,
        sourceRef = attachmentRef(mail, file.position)?.let { ServerJson.encodeToString(AttachmentRef.serializer(), it) },
    )

    private suspend fun senderFor(source: Source): Sender? =
        Identities.pick(identities(), source.mail.accountId, (source.details.to + source.details.cc).mapNotNull { it.address }, kinds())

    private fun base(accountId: String, sender: Sender?, mode: String): DraftEntity {
        val at = now()
        return DraftEntity(
            accountId = sender?.identity?.accountId?.ifEmpty { null } ?: accountId, serverDraftId = UUID.randomUUID().toString(), identityId = sender?.identity?.id,
            fromAddress = sender?.fromAddress, mode = mode, sendKey = UUID.randomUUID().toString(), updatedAt = at, savedAt = at,
        )
    }

    private suspend fun signed(draft: DraftEntity): DraftEntity {
        val settings = settings()
        val identity = identities().firstOrNull { it.id == draft.identityId }
        val signature = identity?.takeIf { Signatures.wanted(it, draft.mode) }?.let { Signatures.choose(it) }
        return draft.copy(
            requestReceipt = settings.requestReadReceipt, bodyStyle = FONTS[settings.composeFont]?.let { "font-family:$it" },
            signatureHtml = identity?.let { Signatures.html(it, signature) }, signatureId = signature?.id,
        )
    }

    private suspend fun quote(source: Source, lead: String): String? = withContext(Dispatchers.Default) {
        val html = source.html ?: return@withContext null
        val person = source.details.from.firstOrNull() ?: WirePerson(source.mail.fromName, source.mail.fromAddress)
        val who = person.name.orEmpty().ifBlank { person.address.orEmpty() }
        val at = LONG_DATE.format(Instant.ofEpochMilli(source.mail.date).atZone(ZoneId.systemDefault()))
        "<div class=\"quoted-block\">$lead<br><div class=\"quote-header\">${escapeHtml("Am $at schrieb $who:")}</div>\n" +
            "<blockquote style=\"${RichHtml.QUOTE_STYLE}\">${QuoteHtml.clean(html, wrap = true)}</blockquote></div>"
    }

    private suspend fun original(mail: MailEntity, kind: String): String? =
        placeOf(mail)?.let { ServerJson.encodeToString(OriginalRef.serializer(), OriginalRef(mail.accountId, it.folder, it.uid, it.uidv, kind)) }

    private class Place(val folder: String, val uid: JsonPrimitive, val uidv: String?)

    /** Wo die Mail am Server liegt, am liebsten nicht in Gmails „Alle Nachrichten“. */
    private suspend fun placeOf(mail: MailEntity): Place? {
        val folders = db.folders().ofAccount(mail.accountId).associateBy { it.id }
        val kind = db.accounts().byId(mail.accountId)?.kind ?: AccountKind.IMAP
        return db.mails().addressesOf(mail.id).filter { it.uid != null && folders[it.folderId]?.rows != FolderRows.NONE }
            .minByOrNull { if (folders[it.folderId]?.role == FolderRole.ALL) 1 else 0 }
            ?.let { address -> folders[address.folderId]?.let { Place(it.path, uidForServer(address.uid!!, kind), it.uidValidity) } }
    }

    private suspend fun attachmentRef(mail: MailEntity, position: Int): AttachmentRef? =
        placeOf(mail)?.let { AttachmentRef(mail.accountId, it.folder, it.uid, it.uidv, mail.messageId?.let { id -> "<$id>" }, position) }

    /** Der Verweis, wie er heute stimmt. Ist die Mail nicht mehr auf dem Handy, gilt der von damals, der Server sucht dann selbst. */
    suspend fun currentRef(file: DraftAttachmentEntity): AttachmentRef? =
        file.sourceMailId?.let { db.mails().byId(it) }?.let { attachmentRef(it, file.sourcePosition ?: return null) }
            ?: file.sourceRef?.let { ServerJson.decodeFromString(AttachmentRef.serializer(), it) }

    suspend fun currentOriginal(draft: DraftEntity): OriginalRef? {
        val stored = draft.original?.let { ServerJson.decodeFromString(OriginalRef.serializer(), it) }
        val place = draft.sourceMailId?.let { db.mails().byId(it) }?.let { mail -> placeOf(mail)?.let { mail.accountId to it } } ?: return stored
        return OriginalRef(place.first, place.second.folder, place.second.uid, place.second.uidv, stored?.kind ?: if (draft.mode == DraftMode.FORWARD) "forward" else "reply")
    }

    // Entwürfe vom Server

    /**
     * Öffnet einen Entwurf, der als Mail im Ordner liegt. Liegt er schon auf dem Handy und ist
     * dort weitergeschrieben worden, gilt der vom Handy: Beim Speichern fällt dann auf, dass es
     * zwei Fassungen gibt, und beide bleiben.
     * @param plain Der Nutzer will ihn trotz verlorener Formatierung hier weiterschreiben.
     */
    suspend fun openServer(mailId: Long, plain: Boolean = false): OpenedDraft {
        val source = source(mailId) ?: return OpenedDraft.Gone
        val place = placeOf(source.mail) ?: return OpenedDraft.Gone
        val known = dao.byPlace(source.mail.accountId, place.folder, place.uid.content) ?: source.details.draftId?.let { dao.byServerId(it) }
        if (known != null) {
            if (known.state == DraftState.DISCARDED && dao.undiscard(known.id) > 0) return OpenedDraft.Ready(known.id)
            if (known.state != DraftState.EDITING) return OpenedDraft.InOutbox
            if (known.serverUid == place.uid.content || known.dirty || held(known.id)) return OpenedDraft.Ready(known.id)
        }
        val html = source.html ?: return OpenedDraft.NotLoaded
        if (source.mail.bodyState != BodyState.STORED) return OpenedDraft.NotLoaded
        val parts = withContext(Dispatchers.Default) { ComposeHtml.split(QuoteHtml.clean(html)) }
        val loses = withContext(Dispatchers.Default) { RichHtml.losesFormatting(parts.body) }
        if (loses && !plain) return OpenedDraft.WouldLose
        val body = if (loses) withContext(Dispatchers.Default) { RichHtml.write(RichHtml.read(parts.body)) } else parts.body
        val rest = parts.signature.orEmpty() + parts.quote.orEmpty()
        val attached = source.files.map { file ->
            val shown = file.contentId != null && "cid:${file.contentId}" in rest
            referTo(source.mail, file).copy(fromDraft = true, contentId = file.contentId.takeIf { shown })
        }
        val sender = Identities.pick(identities(), source.mail.accountId, source.details.from.mapNotNull { it.address }, kinds())
        val link = linkOf(source.mail.accountId, place.folder, place.uid.content)
        val linked = link?.original?.let { at -> at.uid?.let { db.mails().idAt(at.accountId, at.folder, it.content) } }
        val draft = base(source.mail.accountId, sender, if (link?.kind == "forward") DraftMode.FORWARD else if (source.details.inReplyTo != null) DraftMode.REPLY else DraftMode.NEW).copy(
            accountId = source.mail.accountId, serverDraftId = source.details.draftId ?: UUID.randomUUID().toString(),
            sourceMailId = linked, original = link?.original?.let { at ->
                at.uid?.let { ServerJson.encodeToString(OriginalRef.serializer(), OriginalRef(at.accountId, at.folder, it, kind = link.kind.ifEmpty { "reply" })) }
            },
            inReplyTo = source.details.inReplyTo, referenceIds = referencesOf(source.details.references).joinToString(" ").ifEmpty { null },
            recipientsTo = line(source.details.to), recipientsCc = line(source.details.cc), recipientsBcc = line(source.details.bcc), subject = source.mail.subjectOriginal ?: source.mail.subject,
            bodyHtml = body, bodyStyle = parts.bodyStyle, signatureHtml = parts.signature, quoteHtml = parts.quote, quoteAbove = parts.quoteAbove,
            priority = source.details.priority?.takeIf { it == "high" || it == "low" } ?: "normal", requestReceipt = source.details.wantsReceipt,
            serverAccountId = source.mail.accountId, serverFolder = place.folder, serverUid = place.uid.content, serverUidv = place.uidv,
        )
        if (known != null) delete(known.id)
        return OpenedDraft.Ready(dao.insert(draft, attached))
    }

    private suspend fun linkOf(accountId: String, folder: String, uid: String) =
        document(DRAFT_STATE, WireDraftState.serializer())?.links?.firstOrNull { it.draftAccountId == accountId && it.draftFolder == folder && it.draftUid?.content == uid }

    private fun line(people: List<WirePerson>) = Recipients.format(people.map(Recipients::of).filter { it.address.isNotEmpty() || it.name.isNotEmpty() })

    /** Ein Entwurf aus dem, was der Server beim Zurücknehmen einer geplanten Mail herausgibt. Die Dateien liegen schon auf dem Handy. */
    suspend fun fromPayload(payload: Map<String, JsonElement>, taken: List<Pair<DraftFiles.Taken, String?>>, recallKey: String, maybeSent: Boolean, lostFiles: Int = 0): Long {
        fun text(name: String) = (payload[name] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val identity = identities().let { all -> all.firstOrNull { it.id == text("identityId") } ?: Identities.usual(all, null) }
        val html = text("html").ifEmpty { text("text").takeIf { it.isNotEmpty() }?.let { "<div>${escapeHtml(it).replace("\n", "<br>")}</div>" }.orEmpty() }
        val parts = withContext(Dispatchers.Default) { ComposeHtml.split(QuoteHtml.clean(html)) }
        val draft = base(identity?.accountId.orEmpty(), identity?.let { Sender(it, text("fromAddress").ifEmpty { null }) }, DraftMode.NEW).copy(
            serverDraftId = text("draftId").ifEmpty { UUID.randomUUID().toString() }, fromName = text("fromName").ifEmpty { null },
            recipientsTo = text("to"), recipientsCc = text("cc"), recipientsBcc = text("bcc"), subject = text("subject"),
            inReplyTo = text("inReplyTo").ifEmpty { null }, referenceIds = text("references").ifEmpty { null }, original = (payload["original"])?.toString()?.takeIf { it.startsWith("{") },
            bodyHtml = parts.body, bodyStyle = parts.bodyStyle, signatureHtml = parts.signature, quoteHtml = parts.quote, quoteAbove = parts.quoteAbove,
            priority = text("priority").ifEmpty { "normal" }, requestReceipt = text("readReceipt") == "true", followUpDays = text("followUpDays").toIntOrNull(), savedAt = null,
            state = if (maybeSent) DraftState.FAILED else DraftState.EDITING, error = DraftError.MAYBE_SENT.takeIf { maybeSent }, queuedAt = now().takeIf { maybeSent }, fileCount = lostFiles,
        )
        return dao.insertRecalled(draft, taken.map { (file, cid) -> DraftAttachmentEntity(0, 0, file.name, file.mimeType, file.size, storedPath = file.path, contentId = cid?.ifEmpty { null }) }, recallKey)
    }

    /** Anhänge, die dazugehören und nicht mehr da sind. [names] kann kürzer sein als [count]. */
    class Missing(val count: Int, val names: List<String>, val positions: List<Int>)

    suspend fun missing(id: Long): Missing? {
        val there = dao.attachments(id)
        val gone = withContext(Dispatchers.IO) { there.filter { file -> file.storedPath?.let { !File(it).exists() } ?: (currentRef(file) == null) } }
        val count = gone.size + ((dao.byId(id)?.fileCount ?: 0) - there.size).coerceAtLeast(0)
        return if (count == 0) null else Missing(count, gone.map { it.name }, gone.map { it.position })
    }

    /** Was der Editor nicht ohne Verlust bearbeiten kann, darf er auch nach dem Zurückholen nicht still verändern. */
    suspend fun losesFormatting(draft: DraftEntity) = withContext(Dispatchers.Default) { RichHtml.losesFormatting(draft.bodyHtml) }

    /** Dasselbe für eine Mail, die noch beim Server wartet. [html] steht so in ihrer Vorschau. */
    suspend fun losesFormatting(html: String) = withContext(Dispatchers.Default) { RichHtml.losesFormatting(ComposeHtml.split(QuoteHtml.clean(html)).body) }

    /** Der Nutzer will ihn trotzdem hier bearbeiten: nur noch einfacher Text, Zitat und Signatur bleiben. */
    suspend fun simplify(id: Long) {
        val draft = dao.byId(id) ?: return
        dao.simplify(id, withContext(Dispatchers.Default) { RichHtml.write(RichHtml.read(draft.bodyHtml)) }, now())
    }

    // Aufräumen

    /** Nach dem Schließen: Hat der Nutzer nichts geschrieben, bleibt auch nichts liegen. Wahr, wenn es etwas zu sichern gibt. */
    suspend fun closed(id: Long): Boolean {
        open -= id
        val draft = dao.byId(id) ?: return false
        if (draft.state != DraftState.EDITING) return false
        if (draft.serverUid == null && (!draft.dirty || isEmpty(draft))) {
            delete(id)
            return false
        }
        return draft.dirty
    }

    suspend fun isEmpty(draft: DraftEntity): Boolean {
        val given = draft.prefilled?.let { ServerJson.decodeFromString(STRINGS, it) }.orEmpty()
        return draft.bodyHtml.let { MARKUP.replace(it, "").replace("&nbsp;", "").isBlank() } && draft.quoteHtml == null && draft.subject.isBlank() &&
            listOf(draft.recipientsTo, draft.recipientsCc, draft.recipientsBcc).all { it.isBlank() || it in given } && dao.attachments(draft.id).isEmpty()
    }

    suspend fun delete(id: Long) {
        val stored = dao.attachments(id).mapNotNull { it.storedPath }
        dao.delete(id)
        withContext(Dispatchers.IO) { stored.forEach { java.io.File(it).delete() } }
    }

    /** Für einen anderen Benutzer: nichts davon gehört ihm. */
    suspend fun deleteAll() {
        dao.deleteAll()
        dao.deleteRecalls()
        withContext(Dispatchers.IO) { files.deleteAll() }
    }

    fun html(draft: DraftEntity): String =
        ComposeHtml.join(ComposeParts(draft.bodyHtml.ifEmpty { "<div><br></div>" }, draft.signatureHtml, draft.quoteHtml, draft.quoteAbove, draft.bodyStyle))

    private fun referencesOf(element: JsonElement?): List<String> = when (element) {
        is JsonArray -> element.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        is JsonPrimitive -> element.contentOrNull.orEmpty().split(Regex("\\s+")).filter { it.isNotEmpty() }
        else -> emptyList()
    }

    companion object {
        const val IDENTITIES = "identities"
        const val CONTACTS = "contacts"
        const val TEMPLATES = "templates"
        const val GROUPS = "contact-groups"
        const val DRAFT_STATE = "draft-state"
        const val SCHEDULED = "scheduled"
        const val FOLLOW_UPS = "follow-ups"

        val STRINGS = ListSerializer(String.serializer())
        private val REPLIED = Regex("^(re|aw)\\s*:", RegexOption.IGNORE_CASE)
        private val FORWARDED = Regex("^(fwd?|wg)\\s*:", RegexOption.IGNORE_CASE)
        private val MARKUP = Regex("<[^>]*>")
        private val LONG_DATE = DateTimeFormatter.ofPattern("EEEE, d. MMMM yyyy 'um' HH:mm", Locale.GERMAN)

        /** Wie am Desktop (public/js/compose.js, FONT_STACK). Die Vorgabe `system-ui` setzt nichts. */
        private val FONTS = mapOf(
            "Arial" to "Arial, Helvetica, sans-serif", "Georgia" to "Georgia, serif", "Verdana" to "Verdana, Geneva, sans-serif", "Tahoma" to "Tahoma, Geneva, sans-serif",
            "Trebuchet MS" to "'Trebuchet MS', Helvetica, sans-serif", "Times New Roman" to "'Times New Roman', Times, serif", "Courier New" to "'Courier New', Courier, monospace",
            "Roboto" to "Roboto, Arial, sans-serif", "Open Sans" to "'Open Sans', Arial, sans-serif",
        )
    }
}

/** Auf dem Handy steht etwas, das der Server noch nicht hat. */
val DraftEntity.dirty: Boolean get() = savedAt == null || updatedAt > savedAt
