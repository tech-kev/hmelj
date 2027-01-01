package com.hmelj.app.ui.compose

import android.net.Uri
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.OpenedDraft
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.compose.Recipients
import com.hmelj.app.data.compose.WireScheduled
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.RecallEntity
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.net.ServerResult
import com.hmelj.app.data.net.encodePath
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.sync.ComposeDocuments
import com.hmelj.app.sync.MailNews
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import com.hmelj.app.ui.sort.Message
import com.hmelj.app.ui.sort.shortMoment
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Eine Rückfrage, bevor es ans Schreiben geht. */
sealed interface ComposeAsk {
    /** Die Mail ging an mehrere, geantwortet würde nur einem. */
    data class ReplyWho(val mailId: Long, val others: List<String>) : ComposeAsk

    /** Der Entwurf vom Desktop enthält Formatierung, die der Editor nicht kennt. */
    data class LosesFormatting(val mailId: Long) : ComposeAsk

    /** Dasselbe für einen Entwurf, der schon auf dem Handy liegt. */
    data class LosesHere(val draftId: Long) : ComposeAsk

    /** Und für eine geplante Mail. Sie bleibt geplant, solange der Nutzer nicht zustimmt. */
    data class LosesPlanned(val item: WireScheduled) : ComposeAsk

    /** „Allen antworten“, aber an wen sie ging, steht noch nicht auf dem Handy. */
    data class UnknownOthers(val mailId: Long) : ComposeAsk

    /** Eine andere Zeit für eine geplante Mail. Genau eins von beidem ist gesetzt: auf dem Handy geschrieben oder woanders. */
    data class NewTime(val subject: String, val sendAt: Long, val draftId: Long?, val serverId: String?) : ComposeAsk
}

/**
 * Der Weg einer geschriebenen Mail, für alle Seiten derselbe: anfangen, öffnen, senden,
 * zurückholen. Gehört der App und nicht einer Seite, damit nichts abbricht, wenn der Nutzer
 * gleich weitergeht.
 */
class Outgoing(private val app: HmeljApplication) {
    private val dao get() = app.database.drafts()
    private val drafts get() = app.drafts
    private val messages get() = app.messages

    private val wanted = MutableStateFlow<Long?>(null)
    private val question = MutableStateFlow<ComposeAsk?>(null)
    private val starting = AtomicBoolean()

    /** Dieser Entwurf soll auf den Bildschirm. */
    val toOpen: StateFlow<Long?> = wanted
    val asking: StateFlow<ComposeAsk?> = question

    init {
        app.scope.launch { announceLate() }
        app.scope.launch {
            app.mailSender.news.collect {
                when (it) {
                    MailNews.ALREADY_SENT -> messages.say(TOO_LATE)
                    MailNews.TWO_VERSIONS -> messages.say("Der Entwurf wurde auch woanders geändert oder gelöscht. Deine Fassung vom Handy ist gesichert.")
                    MailNews.RECALLED_ELSEWHERE -> messages.say("Ein anderes Gerät hat diese Mail schon zurückgeholt. Hier liegt sie als Entwurf.")
                }
            }
        }
    }

    /** Fertig geworden, als niemand mehr darauf wartete. Was vielleicht hinausging, meldet der Postausgang. */
    private suspend fun announceLate() {
        app.mailSender.recalls.done.collect { end ->
            val id = end.draftId ?: return@collect
            if (end.maybeSent || end.key in awaited || !told.add(end.key)) return@collect
            val subject = subjectOf(dao.byId(id)?.subject ?: return@collect)
            messages.say(if (end.withoutFiles) "„$subject“ ist zurück, aber ohne ihre Anhänge" else "„$subject“ ist zurück und bleibt als Entwurf", "Öffnen") { edit(id) }
        }
    }

    fun opened(id: Long) {
        wanted.compareAndSet(id, null)
    }

    fun ask(ask: ComposeAsk) {
        question.value = ask
    }

    fun closeAsk() {
        question.value = null
    }

    /** Zweimal schnell getippt fängt nicht zwei Mails an. */
    private fun start(block: suspend () -> Long?) {
        if (wanted.value != null || !starting.compareAndSet(false, true)) return
        app.scope.launch {
            try {
                // Gehört ab jetzt dem Fenster, das gleich aufgeht. Bis dahin räumt ihn niemand weg.
                withDatabaseErrors({ null.also { messages.say(FULL) } }) { block()?.also(app.prefs::holdDraft) }?.let { wanted.value = it }
            } finally {
                starting.set(false)
            }
        }
    }

    // Anfangen

    fun write(accountId: String?) = start { drafts.blank(accountId) }

    /** Ein `mailto:`-Link. Was er einträgt, sieht der Nutzer, bevor etwas hinausgeht. */
    fun write(prefill: Prefill, accountId: String? = null) = start { drafts.blank(accountId, prefill) }

    /** Geteiltes aus einer anderen App. Dateien werden gleich kopiert, das Leserecht endet mit der Seite. */
    fun share(prefill: Prefill, files: List<Uri>) = start {
        val id = drafts.blank(null, prefill)
        app.prefs.holdDraft(id)
        attach(id, files)
        id
    }

    /** @param plain Der Nutzer weiß, dass aufwendige Formatierung verloren geht. */
    fun edit(id: Long, plain: Boolean = false) = start {
        val draft = dao.byId(id)
        if (draft != null && drafts.losesFormatting(draft)) {
            if (!plain) return@start null.also { question.value = ComposeAsk.LosesHere(id) }
            drafts.simplify(id)
        }
        id
    }

    /** @param sure Der Nutzer weiß, dass die Mail an mehrere ging, und will nur dem Absender antworten. */
    fun reply(mailId: Long, all: Boolean, sure: Boolean = false) = start {
        val source = source(mailId) ?: return@start null.also { messages.say(GONE) }
        // An wen sie ging und wohin Antworten sollen, kommt erst mit dem Text.
        if (all && source.html == null) return@start null.also { question.value = ComposeAsk.UnknownOthers(mailId) }
        if (!all && !sure && drafts.settings().replyAllNudge) {
            val others = drafts.others(source)
            if (others.isNotEmpty()) return@start null.also { question.value = ComposeAsk.ReplyWho(mailId, others) }
        }
        if (source.html == null) messages.say("Ohne Zitat, denn diese Mail ist noch nicht ganz auf dem Handy. Prüfe den Empfänger.")
        drafts.reply(source, all)
    }

    fun forward(mailId: Long) = start {
        val source = source(mailId) ?: return@start null.also { messages.say(GONE) }
        // Ohne ihren Text wäre es keine Weiterleitung.
        if (source.html == null) null.also { messages.say("Weiterleiten geht, sobald der Text dieser Mail auf dem Handy ist") } else drafts.forward(source)
    }

    private suspend fun source(mailId: Long): Drafts.Source? {
        val now = drafts.source(mailId) ?: return null
        if (now.html != null) return now
        withTimeoutOrNull(LOAD_MS) { app.content.loadNow(mailId) }
        return drafts.source(mailId)
    }

    /** Ein Entwurf aus dem Ordner. */
    fun openDraft(mailId: Long, plain: Boolean = false) = start {
        var found = drafts.openServer(mailId, plain)
        if (found == OpenedDraft.NotLoaded) {
            withTimeoutOrNull(LOAD_MS) { app.content.loadNow(mailId) }
            found = drafts.openServer(mailId, plain)
        }
        when (found) {
            is OpenedDraft.Ready -> return@start found.id
            OpenedDraft.WouldLose -> question.value = ComposeAsk.LosesFormatting(mailId)
            OpenedDraft.NotLoaded -> messages.say("Der Text dieses Entwurfs ist noch nicht auf dem Handy")
            OpenedDraft.InOutbox -> messages.say("Dieser Entwurf steht schon im Postausgang")
            OpenedDraft.Gone -> messages.say("Diesen Entwurf gibt es nicht mehr")
        }
        null
    }

    /** Öffnet eine Mail zum Lesen, einen Entwurf zum Weiterschreiben. */
    fun openMail(mailId: Long, read: () -> Unit) {
        app.scope.launch { if (withDatabaseErrors({ false }) { app.database.mails().isDraft(mailId) }) openDraft(mailId) else withContext(Dispatchers.Main) { read() } }
    }

    /** Kopiert Dateien an den Entwurf. Sagt selbst, was nicht ging. */
    suspend fun attach(draftId: Long, uris: List<Uri>) {
        var refused = 0
        for ((i, uri) in uris.withIndex()) {
            val used = dao.attachments(draftId).sumOf { it.size }
            when (val outcome = app.draftFiles.take(uri, DraftFiles.LIMIT - used)) {
                is DraftFiles.Outcome.Done -> add(draftId, outcome.file)
                DraftFiles.Outcome.Refused -> refused++
                DraftFiles.Outcome.TooBig -> return messages.say(if (uris.size == 1) TOO_BIG else "Nur $i von ${uris.size} Dateien passen in die Mail, zusammen höchstens 37 MB")
                DraftFiles.Outcome.Full -> return messages.say(FULL)
            }
        }
        if (refused > 0) messages.say(if (uris.size == 1) "Diese Datei lässt sich nicht lesen" else "$refused Dateien ließen sich nicht lesen")
    }

    suspend fun add(draftId: Long, file: DraftFiles.Taken) {
        val kept = dao.addAttachment(DraftAttachmentEntity(draftId, 0, file.name, file.mimeType, file.size, storedPath = file.path), System.currentTimeMillis())
        // Inzwischen verworfen: Dann braucht auch die Kopie niemand mehr.
        if (!kept) withContext(Dispatchers.IO) { File(file.path).delete() }
    }

    // Senden

    /** @param at null: sofort. Der Text ist dann schon gesichert. */
    suspend fun send(id: Long, at: Long?): Boolean {
        val queued = withDatabaseErrors({ 0.also { messages.say(FULL) } }) { dao.queue(id, UUID.randomUUID().toString(), at, System.currentTimeMillis()) }
        if (queued == 0) return false
        app.mailOutbox.queued()
        announce(id, at)
        return true
    }

    private suspend fun announce(id: Long, at: Long?) {
        val offline = app.link.offlineSince.value != null
        val undo = { app.scope.launch { takeBack(id) }.let { } }
        val seconds = drafts.settings().undoSendSeconds
        messages.show(
            when {
                app.sessions.session.value?.expired == true -> Message("Geht raus, sobald du dich wieder angemeldet hast", UNDO, onButton = undo)
                at != null && offline -> Message("Geplant für ${shortMoment(at)}. Der Server übernimmt, sobald er wieder da ist.", UNDO, onButton = undo)
                at != null -> Message("Geplant für ${shortMoment(at)}", UNDO, onButton = undo)
                offline -> Message("Geht raus, sobald der Server da ist", UNDO, onButton = undo)
                seconds <= 0 -> Message("Wird gesendet")
                // Etwas kürzer als die Frist am Server, sonst käme das letzte Antippen zu spät.
                else -> Message("Wird gesendet", UNDO, onButton = undo, millis = seconds * 1000 - MARGIN_MS)
            },
        )
    }

    /** Die Mail wieder zum Schreiben öffnen, gleich wie weit sie ist. */
    fun editAgain(id: Long) {
        app.scope.launch { takeBack(id) }
    }

    private suspend fun takeBack(id: Long) = withdraw(id) { edit(id) }

    /**
     * Nimmt sie zurück. [done] läuft erst, wenn feststeht, dass sie nicht hinausgeht. Bis dahin
     * sagt die App, dass sie es noch kann.
     */
    private suspend fun withdraw(id: Long, done: () -> Unit) {
        val state = dao.byId(id)?.state ?: return messages.say(TOO_LATE)
        if (state == DraftState.EDITING) return done()
        // Gescheitertes liegt nicht mehr beim Server, es sei denn, er hat es in seiner Warteschlange behalten.
        if (dao.takeBack(id) > 0 || dao.takeBackFailed(id, UUID.randomUUID().toString(), System.currentTimeMillis()) > 0) return done()
        if (dao.recall(id, discard = false) == 0 && dao.byId(id)?.state != DraftState.RECALLING) return messages.say(TOO_LATE)
        app.mailOutbox.queued()
        val waiting = dao.observe(id)
        val end = withTimeoutOrNull(RECALL_MS) { Recalled(waiting.first { it?.state != DraftState.RECALLING }) }
        if (end != null) {
            // Ging sie doch noch hinaus oder ist es unklar, sagt das die Meldung dafür.
            if (end.draft?.state == DraftState.EDITING) done()
            return
        }
        messages.say(NOT_YET_BACK)
        val late = waiting.first { it?.state != DraftState.RECALLING }
        if (late?.state == DraftState.EDITING) messages.say("„${subjectOf(late.subject)}“ ist zurück und bleibt als Entwurf", "Öffnen") { edit(id) }
    }

    private class Recalled(val draft: DraftEntity?)

    /** Zurück zu den Entwürfen, ohne sie zu öffnen. */
    fun keepAsDraft(id: Long) {
        app.scope.launch { withdraw(id) { messages.say("Wird nicht gesendet und bleibt als Entwurf", "Öffnen") { edit(id) } } }
    }

    /** „Noch einmal senden“ nach einem Fehler. Ein neuer Versuch beginnt nur hier, nie von selbst. */
    fun again(id: Long) {
        app.scope.launch {
            val draft = dao.byId(id) ?: return@launch
            if (draft.plannedElsewhere) return@launch
            val started = if (draft.sendId != null) dao.repeat(id) else dao.queue(id, UUID.randomUUID().toString(), null, System.currentTimeMillis(), draft.resend)
            if (started > 0) app.mailOutbox.queued()
        }
    }

    /** Bei einzelnen abgelehnten Empfängern: dieselbe Mail nur an sie. */
    fun onlyRejected(id: Long) {
        app.scope.launch {
            val draft = dao.byId(id) ?: return@launch
            val line = Recipients.format(Recipients.parse(draft.errorText.orEmpty()))
            if (dao.onlyFor(id, line, UUID.randomUUID().toString(), UUID.randomUUID().toString(), System.currentTimeMillis()) > 0) edit(id)
        }
    }

    fun understood(id: Long) {
        app.scope.launch { drafts.delete(id) }
    }

    fun newTime(draftId: Long, at: Long) {
        app.scope.launch {
            val draft = dao.byId(draftId) ?: return@launch
            val waiting = dao.changeTime(draftId, at) > 0
            if (!waiting && draft.sendId == null) return@launch underWay()
            val done = waiting || draft.sendId?.let { reschedule(it, at) } == true
            if (!waiting && done) dao.newTime(draftId, at)
            if (done) messages.say("Geplant für ${shortMoment(at)}")
        }
    }

    /** Ein Versuch blieb ohne Antwort. Ob der Server sie schon hat, klärt erst der nächste. */
    private fun underWay() {
        app.mailOutbox.queued()
        messages.say("Die Mail ist gerade auf dem Weg zum Server. Versuch es gleich noch einmal.")
    }

    fun newTime(serverId: String, at: Long) {
        app.scope.launch { if (reschedule(serverId, at)) messages.say("Geplant für ${shortMoment(at)}") }
    }

    private suspend fun reschedule(serverId: String, at: Long): Boolean {
        val result = app.link.client()?.patch("api/scheduled/${encodePath(serverId)}", JsonObject(mapOf("sendAt" to JsonPrimitive(at))), JsonElement.serializer())
        if (result is ServerResult.Success) app.documents.refresh(ComposeDocuments.MOVING) else explain(result)
        return result is ServerResult.Success
    }

    private fun explain(result: ServerResult<*>?) = messages.say(
        when {
            result !is ServerResult.Rejected -> NEEDS_CONNECTION
            result.status == 404 -> "Diese Mail wartet nicht mehr"
            result.status == 409 -> "Zu spät, die Mail geht gerade raus"
            else -> "Das hat der Server nicht übernommen"
        },
    )

    /** „Jetzt senden“ bei einer geplanten Mail. */
    fun sendNow(draft: DraftEntity?, serverId: String?) {
        app.scope.launch {
            val now = System.currentTimeMillis()
            if (draft != null && dao.changeTime(draft.id, null) > 0) return@launch app.mailOutbox.queued()
            val id = draft?.sendId ?: serverId ?: return@launch underWay()
            if (!reschedule(id, now)) return@launch
            if (draft != null) dao.newTime(draft.id, null)
            app.mailOutbox.kick()
            messages.say("Wird gesendet")
        }
    }

    /** Welches Zurückholen gerade jemand abwartet. Alles andere meldet sich, wenn es fertig ist. */
    private val awaited = ConcurrentHashMap.newKeySet<String>()

    /** Wessen Ende schon gemeldet ist. Der Wartende und [announceLate] hören es gleichzeitig, sagen soll es nur einer. */
    private val told = ConcurrentHashMap.newKeySet<String>()

    /**
     * Eine geplante Mail, die woanders geschrieben wurde, aufs Handy holen. Kommt die Antwort
     * nicht, läuft es im Hintergrund weiter: Verschickt wird sie dann schon nicht mehr.
     * @param open false: „Nicht senden“, sie bleibt als Entwurf, so wie sie ist
     * @param plain Der Nutzer weiß, dass aufwendige Formatierung verloren geht.
     */
    fun editScheduled(item: WireScheduled, open: Boolean, plain: Boolean = false) = start {
        val client = app.link.client() ?: return@start null.also { messages.say(NEEDS_CONNECTION) }
        val key = dao.recallFor(item.id)?.key ?: run {
            val before = client.get("api/scheduled/${encodePath(item.id)}", JsonObject.serializer())
            if (before !is ServerResult.Success) return@start null.also { explain(before) }
            // Gefragt wird vorher. Danach hätte der Server das Original schon hergegeben.
            if (open && !plain && drafts.losesFormatting((before.value["html"] as? JsonPrimitive)?.contentOrNull.orEmpty())) return@start null.also { question.value = ComposeAsk.LosesPlanned(item) }
            UUID.randomUUID().toString().also {
                dao.putRecall(RecallEntity(it, item.id, open = open, preview = before.value.toString(), subject = item.subject, createdAt = System.currentTimeMillis()))
            }
        }
        awaited += key
        var said = false
        val end = coroutineScope {
            val back = async(start = CoroutineStart.UNDISPATCHED) { app.mailSender.recalls.done.first { it.key == key } }
            app.mailOutbox.queued()
            var result = withTimeoutOrNull(RECALL_MS) { back.await() }
            val mine = result != null && told.add(key)
            awaited -= key
            if (result == null) {
                // Ab hier meldet es sich selbst. Ist es gerade eben fertig geworden, kommt die Meldung noch hier an.
                if (dao.recallFor(item.id) != null) messages.say(NOT_YET_BACK) else result = withTimeoutOrNull(RECALL_MS) { back.await() }
            }
            said = !mine && result != null && !told.add(key)
            back.cancel()
            result
        }
        val id = end?.draftId ?: return@start null
        app.scope.launch { app.documents.refresh(ComposeDocuments.MOVING) }
        if (end.withoutFiles) messages.say("Die Anhänge gingen verloren. Hänge sie bitte neu an.")
        if (end.maybeSent) return@start null
        if (open) {
            if (plain) drafts.simplify(id)
            return@start id
        }
        if (!end.withoutFiles && !said) messages.say("Wird nicht gesendet und bleibt als Entwurf", "Öffnen") { edit(id) }
        null
    }

    // Schließen und verwerfen

    /** Der Editor ist zu. Was geschrieben ist, steht schon in der Datenbank. */
    fun closed(id: Long) {
        app.scope.launch {
            withDatabaseErrors({ }) {
                if (!drafts.closed(id)) return@withDatabaseErrors
                app.mailOutbox.queued()
                messages.say("Als Entwurf gesichert", "Verwerfen") { discard(id) }
            }
        }
    }

    /** @param hereOnly Nur die Fassung auf dem Handy. Was am Server liegt oder dort geplant ist, bleibt. */
    fun discard(id: Long, hereOnly: Boolean = false) {
        app.scope.launch {
            // Inzwischen wieder geöffnet: Verwerfen kann ihn dann nur sein eigenes Fenster.
            if (drafts.held(id)) return@launch
            if (hereOnly) dao.forgetUpload(id)
            val draft = dao.byId(id) ?: return@launch
            if (draft.serverUid == null && drafts.isEmpty(draft)) return@launch drafts.delete(id)
            if (draft.state == DraftState.EDITING || draft.state == DraftState.FAILED && draft.sendId == null) {
                if (dao.discard(id, System.currentTimeMillis() + DISCARD_MS, UUID.randomUUID().toString()) == 0) return@launch
                messages.say("Entwurf verworfen", UNDO) { app.scope.launch { if (dao.undiscard(id) > 0) edit(id) } }
            } else if (dao.recall(id, discard = true) == 0) {
                return@launch
            }
            app.mailOutbox.queued()
        }
    }

    companion object {
        const val UNDO = "Rückgängig"
        const val FULL = "Das Handy ist voll. Schaffe Platz, dann geht es weiter."
        private const val TOO_LATE = "Zu spät, die Mail ist schon verschickt"
        private const val NOT_YET_BACK = "Wird zurückgeholt, sobald der Server antwortet. Bis dahin kann sie noch hinausgehen."
        private const val GONE = "Diese Mail gibt es nicht mehr"
        private const val TOO_BIG = "Die Datei ist zu groß. In eine Mail passen höchstens 37 MB."
        private const val LOAD_MS = 4_000L
        private const val RECALL_MS = 6_000L
        private const val MARGIN_MS = 1_000

        /** Etwas länger als das Angebot steht, sonst wäre es beim letzten Antippen schon gelöscht. */
        private const val DISCARD_MS = 12_000L
    }
}
