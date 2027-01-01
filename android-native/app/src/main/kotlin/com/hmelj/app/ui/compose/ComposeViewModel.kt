package com.hmelj.app.ui.compose

import android.net.Uri
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.compose.Drafts
import com.hmelj.app.data.compose.Identities
import com.hmelj.app.data.compose.PlainBody
import com.hmelj.app.data.compose.QuoteHtml
import com.hmelj.app.data.compose.Recipient
import com.hmelj.app.data.compose.Recipients
import com.hmelj.app.data.compose.SendGuards
import com.hmelj.app.data.compose.SendQuestion
import com.hmelj.app.data.compose.Signatures
import com.hmelj.app.data.compose.Suggestion
import com.hmelj.app.data.compose.Suggestions
import com.hmelj.app.data.compose.WireContact
import com.hmelj.app.data.compose.WireGroup
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.compose.WireSignature
import com.hmelj.app.data.compose.WireTemplate
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.DraftAttachmentEntity
import com.hmelj.app.data.db.DraftContent
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.withDatabaseErrors
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.data.storage.DraftFiles
import com.hmelj.app.ui.editor.RichHtml
import com.hmelj.app.ui.editor.RichText
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Ein Empfängerfeld: fertige Empfänger und was gerade getippt wird. */
class RecipientField(line: String) {
    val people = mutableStateListOf<Recipient>()

    /** Das Textfeld selbst. Es ist die einzige Quelle, damit auch schnelles Tippen nichts verliert. */
    val input = TextFieldState()
    var typed: String
        get() = input.text.toString()
        set(value) = input.setTextAndPlaceCursorAtEnd(value)

    init {
        val all = Recipients.parse(line)
        // Mitten im Wort beendet: Dort geht es weiter.
        val unfinished = all.lastOrNull()?.takeIf { !it.valid && it.name.isEmpty() }
        people += if (unfinished == null) all else all.dropLast(1)
        typed = unfinished?.address.orEmpty()
    }

    /** Auch Halbfertiges zählt, sonst wäre es nach einem Abbruch weg. */
    val line: String get() = listOf(Recipients.format(people), typed.trim()).filter { it.isNotEmpty() }.joinToString(", ")

    /** Macht aus dem Getippten Empfänger. Wahr, wenn nichts Ungültiges übrig blieb. */
    fun finish(): Boolean {
        take(typed)
        typed = ""
        return people.all { it.valid }
    }

    private fun take(text: String) {
        people += Recipients.parse(text).filter { new -> people.none { it.address.equals(new.address, ignoreCase = true) && it.name == new.name } }
    }

    /** Ein Komma oder eine neue Zeile schließt ab, ein eingefügter Verteiler wird gleich zerlegt. Gehört zur Eingabe selbst, damit kein Zeichen dazwischen fällt. */
    fun entering(onChange: () -> Unit) = InputTransformation {
        val text = toString()
        if (text.any { it == ',' || it == ';' || it == '\n' } && (Recipients.split("$text ").size > 1 || text.trimEnd(' ', '\t').last() in ",;\n")) {
            take(text)
            replace(0, length, "")
        }
        onChange()
    }
}

/**
 * Hält eine Mail, solange sie geschrieben wird. Maßgeblich ist die Datenbank: Jede Änderung
 * steht nach einem Augenblick dort, damit weder ein Anruf noch das Ende der App Text kostet.
 */
class ComposeViewModel(private val app: HmeljApplication) : ViewModel() {
    private val dao = app.database.drafts()
    private val drafts = app.drafts
    private var draft: DraftEntity? = null

    /** Null, solange die Datenbank noch nicht geantwortet hat. */
    var loaded by mutableStateOf<DraftEntity?>(null)
        private set

    /** Den Entwurf gibt es hier nicht mehr, zum Beispiel weil er inzwischen verschickt ist. */
    var gone by mutableStateOf(false)
        private set

    var to by mutableStateOf(RecipientField(""))
        private set
    var cc by mutableStateOf(RecipientField(""))
        private set
    var bcc by mutableStateOf(RecipientField(""))
        private set
    val subjectInput = TextFieldState()
    val subject: String get() = subjectInput.text.toString().replace('\n', ' ')
    var priority by mutableStateOf("normal")
        private set
    var receipt by mutableStateOf(false)
        private set
    var followUpDays by mutableStateOf<Int?>(null)
        private set
    var signature by mutableStateOf<String?>(null)
        private set
    var signatureId by mutableStateOf<String?>(null)
        private set
    var quote by mutableStateOf<String?>(null)
        private set
    var quoteAbove = false
        private set
    var identity by mutableStateOf<WireIdentity?>(null)
        private set
    var fromAddress by mutableStateOf<String?>(null)
        private set

    /** Die letzte Änderung steht noch nicht in der Datenbank, das Handy ist voll. */
    var notSaved by mutableStateOf(false)
        private set

    /** Dateien, die gerade kopiert werden. */
    var attaching by mutableStateOf(0)
        private set

    var identities by mutableStateOf(emptyList<WireIdentity>())
        private set
    var templates by mutableStateOf(emptyList<WireTemplate>())
        private set
    var accounts by mutableStateOf(emptyList<AccountEntity>())
        private set
    private var kinds = emptyMap<String, String>()
    private var groups = emptyList<WireGroup>()
    private var contacts = emptyList<WireContact>()
    private var settings = ServerSettings()
    private var accountId = ""
    private var body = ""
    private var bodyStyle: String? = null

    /** Der Text aus dem Editor, solange es ihn gibt. Ohne Eingabe bleibt [body] Zeichen für Zeichen. */
    private var editor: (() -> RichText)? = null
    private var written = false
    private var changed = false
    private var over = false
    private var lastSaved = 0L
    private val saving = Mutex()
    private val changes = Channel<Unit>(Channel.CONFLATED)
    private val copies = ArrayList<Job>()

    val id: Long get() = draft?.id ?: -1
    lateinit var attachments: StateFlow<List<DraftAttachmentEntity>>
        private set

    /** Der letzte Stand der Zeile, auch wenn es sie nicht mehr gibt. */
    private lateinit var row: StateFlow<DraftEntity?>

    /** Was vor dem Senden fehlt und trotzdem dazugehört. */
    var missing: Drafts.Missing? = null
        private set

    fun open(id: Long) {
        if (draft != null || gone) return
        drafts.open += id
        app.prefs.holdDraft(id)
        // Verschwindet die Zeile wider Erwarten, kennt der Editor die Anhänge noch und legt sie mit ihr neu an.
        attachments = dao.observeAttachments(id).filter { it.isNotEmpty() || dao.byId(id) != null }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())
        row = dao.observe(id).filterNotNull().stateIn(viewModelScope, SharingStarted.Eagerly, null)
        viewModelScope.launch {
            val found = withDatabaseErrors({ null }) { dao.byId(id) }
            if (found == null || found.state != DraftState.EDITING) {
                drafts.open -= id
                app.prefs.releaseDraft(id)
                gone = true
                return@launch
            }
            kinds = drafts.kinds()
            accounts = app.database.accounts().all()
            identities = drafts.identities()
            templates = drafts.templates()
            settings = drafts.settings()
            to = RecipientField(found.recipientsTo)
            cc = RecipientField(found.recipientsCc)
            bcc = RecipientField(found.recipientsBcc)
            subjectInput.setTextAndPlaceCursorAtEnd(found.subject)
            priority = found.priority
            receipt = found.requestReceipt
            followUpDays = found.followUpDays
            signature = found.signatureHtml
            signatureId = found.signatureId
            quote = found.quoteHtml
            quoteAbove = found.quoteAbove
            fromAddress = found.fromAddress
            // Von einem Konto, das es nicht mehr gibt, geht nichts mehr hinaus. Dann wählt der Nutzer neu.
            identity = identities.firstOrNull { it.id == found.identityId }.takeIf { accounts.any { it.id == found.accountId } }
            accountId = found.accountId
            body = found.bodyHtml
            bodyStyle = found.bodyStyle
            lastSaved = found.updatedAt
            draft = found
            loaded = found
            launch {
                for (change in changes) {
                    delay(SAVE_MS)
                    if (!save()) {
                        delay(RETRY_MS)
                        changes.trySend(Unit)
                    }
                }
            }
            groups = drafts.groups()
            contacts = drafts.contacts()
        }
    }

    // Ändern

    private fun touched() {
        changed = true
        changes.trySend(Unit)
    }

    fun entering(field: RecipientField) = field.entering(::touched)

    val enteringSubject = InputTransformation { touched() }

    fun finish(field: RecipientField) {
        if (field.typed.isBlank()) return
        field.finish()
        touched()
    }

    fun add(field: RecipientField, recipient: Recipient) {
        field.typed = ""
        if (field.people.none { it == recipient }) field.people += recipient
        touched()
    }

    fun remove(field: RecipientField, recipient: Recipient) {
        field.people -= recipient
        touched()
    }

    /** Zurück ins Feld, um sie zu verbessern. */
    fun correct(field: RecipientField, recipient: Recipient) {
        field.finish()
        field.people -= recipient
        field.typed = recipient.format()
        touched()
    }

    suspend fun suggestions(field: RecipientField): List<Suggestion> {
        val typed = field.typed
        val already = to.people + cc.people + bcc.people
        return withContext(Dispatchers.Default) { Suggestions.of(typed, identities, groups, contacts, already).take(MOST_SUGGESTIONS) }
    }

    fun choosePriority(value: String) {
        priority = value
        touched()
    }

    fun chooseReceipt(value: Boolean) {
        receipt = value
        touched()
    }

    fun chooseFollowUp(days: Int?) {
        followUpDays = days
        touched()
    }

    /** Eine andere Identität bringt ihre eigene Signatur mit, außer der Nutzer hat sie weggenommen. */
    fun chooseSender(new: WireIdentity, address: String?) {
        val mode = draft?.mode ?: return
        val had = signature != null
        val before = identity
        identity = new
        fromAddress = address?.takeIf { !it.equals(new.email, ignoreCase = true) }
        accountId = new.accountId.ifEmpty { accountId.takeIf { id -> accounts.any { it.id == id } } ?: accounts.firstOrNull()?.id.orEmpty() }
        if (before?.id != new.id && (had || before == null || !Signatures.wanted(before, mode) || before.signatures.isEmpty())) {
            chooseSignature(new.takeIf { Signatures.wanted(it, mode) }?.let { Signatures.choose(it) })
        }
        touched()
    }

    fun mayUse(identity: WireIdentity, address: String) = Identities.allows(identity, address, kinds)

    fun catchAll(identity: WireIdentity): String? = Identities.domainOf(identity)?.takeIf { Identities.catchAll(identity, kinds) }

    fun chooseSignature(chosen: WireSignature?) {
        signature = identity?.let { Signatures.html(it, chosen) }
        signatureId = chosen?.id.takeIf { signature != null }
        touched()
    }

    fun removeQuote() {
        quote = null
        touched()
    }

    /** Die Vorlage für den Editor, mit allem, was er davon behalten kann. */
    suspend fun template(template: WireTemplate): RichText = withContext(Dispatchers.Default) { RichHtml.read(QuoteHtml.clean(template.html)) }

    // Der Text

    /** Wo die Schreibmarke stand, bevor das Textfeld neu entstand. */
    var caret: Int? = null

    suspend fun text(): RichText = withContext(Dispatchers.Default) { RichHtml.read(body) }

    fun bind(content: () -> RichText) {
        editor = content
    }

    /** Das Textfeld verschwindet, zum Beispiel beim Drehen. Sein Inhalt zieht hierher um. */
    fun unbind() {
        takeText()
        editor = null
    }

    fun textChanged() {
        written = true
        touched()
    }

    private fun takeText() {
        val now = editor?.takeIf { written } ?: return
        body = RichHtml.write(now())
        written = false
    }

    // Anhänge

    fun attach(uris: List<Uri>) {
        if (uris.isEmpty()) return
        attaching++
        // Kopiert weiter, auch wenn der Nutzer inzwischen schließt.
        copies += app.scope.launch {
            try {
                withDatabaseErrors({ app.messages.say(Outgoing.FULL) }) { app.outgoing.attach(id, uris) }
            } finally {
                withContext(Dispatchers.Main) { attaching-- }
            }
        }
    }

    /** Die Kamera hat [photo] geschrieben. */
    fun attachPhoto(photo: File) {
        attaching++
        copies += app.scope.launch {
            try {
                val used = dao.attachments(id).sumOf { it.size }
                val outcome = withContext(Dispatchers.IO) { photo.inputStream().use { app.draftFiles.store(it, photoName(), "image/jpeg", DraftFiles.LIMIT - used) } }
                when (outcome) {
                    is DraftFiles.Outcome.Done -> withDatabaseErrors({ app.messages.say(Outgoing.FULL) }) { app.outgoing.add(id, outcome.file) }
                    else -> app.messages.say("Das Foto passt nicht mehr in die Mail")
                }
            } catch (_: IOException) {
                app.messages.say(Outgoing.FULL)
            } finally {
                withContext(Dispatchers.IO) { photo.delete() }
                withContext(Dispatchers.Main) { attaching-- }
            }
        }
    }

    fun detach(file: DraftAttachmentEntity) {
        app.scope.launch {
            withDatabaseErrors({ app.messages.say(Outgoing.FULL) }) {
                dao.removeAttachment(file.draftId, file.position, System.currentTimeMillis())
                file.storedPath?.let { withContext(Dispatchers.IO) { File(it).delete() } }
            }
        }
    }

    // Sichern

    /** Schreibt den jetzigen Stand in die Datenbank. Falsch, wenn das Handy voll ist. */
    private suspend fun save(): Boolean = saving.withLock {
        val old = draft ?: return true
        if (!changed || over) return true
        takeText()
        changed = false
        val at = maxOf(System.currentTimeMillis(), lastSaved + 1)
        val content = DraftContent(
            old.id, accountId, identity?.id ?: old.identityId, fromAddress, old.fromName, to.line, cc.line, bcc.line, subject, body, bodyStyle, signature, signatureId, quote, quoteAbove,
            priority, receipt, followUpDays, at,
        )
        val done = withDatabaseErrors({ false }) {
            // Was zum Server gehörte, weiß nur die Zeile selbst. Fehlt sie, beginnt der Text als neuer Entwurf.
            val lost = old.copy(
                sendKey = UUID.randomUUID().toString(), savedAt = null, serverAccountId = null, serverFolder = null, serverUid = null, serverUidv = null, uploadMark = null,
                fileCount = row.value?.fileCount ?: old.fileCount,
            )
            dao.keep(content, lost, attachments.value)
            true
        }
        if (done) lastSaved = at else changed = true
        notSaved = !done
        done
    }

    /** Die App tritt in den Hintergrund. Ab jetzt kann Android sie jederzeit beenden. */
    fun pause() {
        val id = draft?.id ?: return
        if (over) return
        app.scope.launch(Dispatchers.Main.immediate, CoroutineStart.UNDISPATCHED) {
            save()
            if (over) return@launch
            drafts.open -= id
            app.mailOutbox.queued()
        }
    }

    fun resume() {
        draft?.takeIf { !over }?.let { drafts.open += it.id }
    }

    /** Der Editor geht zu, gleich auf welchem Weg. */
    fun close(discard: Boolean = false) {
        val id = draft?.id ?: return
        if (over) return
        app.scope.launch(Dispatchers.Main.immediate, CoroutineStart.UNDISPATCHED) {
            for (field in listOf(to, cc, bcc)) field.finish()
            // Ohne Platz lebt der Text nur noch hier, also weiter versuchen, bis es klappt.
            while (!save() && !discard) {
                app.messages.say(Outgoing.FULL)
                delay(RETRY_MS)
            }
            // Ein Anhang, der noch kopiert, gehört dazu. Ohne ihn sähe der Entwurf leer aus und verschwände.
            if (!discard) copies.toList().joinAll()
            if (over) return@launch
            over = true
            drafts.open -= id
            app.prefs.releaseDraft(id)
            if (discard) app.outgoing.discard(id) else app.outgoing.closed(id)
        }
    }

    override fun onCleared() = close()

    // Senden

    /** Was vor dem Senden fehlt, als Satz. Null: Es kann losgehen. */
    fun obstacle(): String? {
        val valid = listOf(to, cc, bcc).map { it.finish() }.all { it }
        touched()
        val all = to.people + cc.people + bcc.people
        return when {
            !valid -> "„${all.first { !it.valid }.label}“ ist keine Mailadresse"
            all.isEmpty() -> "Trage zuerst einen Empfänger ein"
            identity == null && accounts.none { it.id == accountId } -> "Wähle zuerst einen Absender"
            attaching > 0 -> "Der Anhang wird noch kopiert"
            else -> null
        }
    }

    suspend fun questions(): List<SendQuestion> {
        takeText()
        val own = body
        // Erst sichern: Fehlt die ganze Zeile, zeigt sich erst danach, was noch da ist.
        save()
        val gone = drafts.missing(id).also { missing = it }
        val count = dao.attachments(id).count { it.contentId == null } + (gone?.count ?: 0)
        return withContext(Dispatchers.Default) { SendGuards.questions(settings, subject, PlainBody.of(own), count) }
            .let { if (gone == null) it else listOf(SendQuestion.FILE_MISSING) + it }
    }

    /** Der Nutzer hat gelesen, dass Anhänge fehlen. @param without Er sendet ohne sie, sonst hängt er sie neu an. */
    suspend fun dropMissing(without: Boolean) {
        val gone = missing ?: return
        missing = null
        withDatabaseErrors({ app.messages.say(Outgoing.FULL) }) { dao.dropMissing(id, gone.positions, without, System.currentTimeMillis()) }
    }

    /** Wahr, wenn sie im Postausgang steht. */
    suspend fun send(at: Long?): Boolean {
        val id = draft?.id ?: return false
        if (over || !save() || !app.outgoing.send(id, at)) return false
        over = true
        drafts.open -= id
        app.prefs.releaseDraft(id)
        return true
    }

    private fun photoName() = "Foto ${java.time.LocalDateTime.now().format(java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH-mm-ss"))}.jpg"

    companion object {
        /** So lange steht getippter Text höchstens nur im Arbeitsspeicher. */
        private const val SAVE_MS = 300L
        private const val RETRY_MS = 5_000L
        private const val MOST_SUGGESTIONS = 8

        val Factory = viewModelFactory { initializer { ComposeViewModel(this[APPLICATION_KEY] as HmeljApplication) } }
    }
}
