package com.hmelj.app.ui.sort

import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.actions.MailActions
import com.hmelj.app.data.actions.Receipt
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.SnoozedEntity
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import com.hmelj.app.ui.settings.number
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Wo der Nutzer die Mails gerade sieht. Ohne Ordner gilt, wo sie liegen. */
data class SortView(val folders: List<Long> = emptyList(), val threaded: Boolean = false) {
    companion object {
        fun of(spec: MailListSpec) = SortView(spec.folders.map { it.folderId }, spec.threaded)
    }
}

/** Was an dem Ort, an dem eine Mail gerade steht, anders ist. */
data class Situation(val archive: Boolean = false, val spam: Boolean = false, val trash: Boolean = false, val drafts: Boolean = false, val sent: Boolean = false)

/** Etwas, das der Nutzer mit Zeilen einer Liste tun will. */
data class Wish(
    val doing: Doing,
    /** Zeilen der Liste. Bei Unterhaltungen stehen sie für alle ihre Mails in [view]. */
    val rows: List<Long>,
    val view: SortView,
    val target: Long? = null,
    val wakeAt: Long? = null,
    /** Ohne Leiste: Man sieht es der Zeile an. */
    val quiet: Boolean = false,
    /** Die Zeilen sind schon alle gemeinten Mails. */
    val exact: Boolean = false,
    /** Ganzer Ordner, der geleert wird. */
    val emptied: FolderEntity? = null,
)

/** Eine Rückfrage vor etwas, das sich nicht oder nur mühsam zurücknehmen lässt. */
class Question(val title: String, val text: String?, val button: String, val dangerous: Boolean, val wish: Wish, val mails: List<Long>)

sealed interface SortSheet {
    data class Move(val rows: List<Long>, val view: SortView, val accountId: String) : SortSheet

    data class Snooze(val rows: List<Long>, val view: SortView) : SortSheet

    /** Eine andere Zeit, oder gleich zurück. [waiting]: Der Server weiß noch nichts davon. */
    data class Resnooze(val subject: String, val wakeAt: Long, val record: SnoozedEntity?, val waiting: Long?, val mailId: Long?) : SortSheet

    data class Mute(val folder: FolderEntity) : SortSheet
}

/** Die Aktion ist eingetragen. [single]: Sie galt nur genau diesen Mails, nicht ihrer Unterhaltung. */
class Handled(val doing: Doing, val rows: List<Long>, val single: Boolean) {
    /** Danach liegt die Mail nicht mehr dort, wo sie offen war. */
    val removes get() = doing in listOf(Doing.ARCHIVE, Doing.UNARCHIVE, Doing.DELETE, Doing.MOVE, Doing.SPAM, Doing.NOT_SPAM, Doing.SNOOZE)
}

/**
 * Der Weg von einer Geste zur Aktion, für alle Seiten derselbe: nachfragen, wo es nötig ist,
 * eintragen, Leiste zeigen. Gehört der App und nicht einer Seite, damit nichts verloren
 * geht, wenn der Nutzer gleich weitergeht.
 */
class Sorter(private val app: HmeljApplication) {
    private val actions get() = app.actions
    private val messages get() = app.messages

    /** Alles nacheinander, in der Reihenfolge der Gesten. */
    private val line = Mutex()

    private val asked = MutableStateFlow<Question?>(null)
    val question: StateFlow<Question?> = asked

    private val open = MutableStateFlow<SortSheet?>(null)
    val sheet: StateFlow<SortSheet?> = open

    private val done = MutableSharedFlow<Handled>(extraBufferCapacity = 16, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    val handled: Flow<Handled> = done

    private fun inOrder(block: suspend () -> Unit) {
        app.scope.launch(start = CoroutineStart.UNDISPATCHED) { line.withLock { block() } }
    }

    fun show(sheet: SortSheet) {
        open.value = sheet
    }

    suspend fun situation(rows: List<Long>, view: SortView): Situation {
        val lying = actions.foldersOf(rows)
        // Liegt sie in der gezeigten Ansicht, zählt die. Sonst alles, wo sie liegt.
        val here = lying.filter { it in view.folders }.ifEmpty { lying.toList() }
        val accounts = app.database.accounts().everyone().map { app.database.folders().ofAccount(it.id) }
        val folders = accounts.flatten().filter { it.id in here }
        val archives = accounts.flatMap { all -> all.firstOrNull { it.role == FolderRole.ARCHIVE }?.let { MailActions.below(it, all) }.orEmpty() }.toSet()
        fun all(test: (FolderEntity) -> Boolean) = folders.isNotEmpty() && folders.all(test)
        return Situation(all { it.id in archives }, all { it.role == FolderRole.SPAM }, all { it.role == FolderRole.TRASH }, all { it.role == FolderRole.DRAFTS }, all { it.role == FolderRole.SENT })
    }

    /** Verschieben geht nur innerhalb eines Kontos. */
    fun chooseFolder(rows: List<Long>, view: SortView) = inOrder {
        val accounts = rows.chunked(500).flatMap { app.database.mails().byIds(it) }.mapTo(HashSet()) { it.accountId }
        when (accounts.size) {
            0 -> Unit
            1 -> open.value = SortSheet.Move(rows, view, accounts.single())
            else -> messages.say("Wähle nur Mails aus einem Konto, um sie zu verschieben")
        }
    }

    fun closeSheet() {
        open.value = null
    }

    fun decline() {
        asked.value = null
    }

    fun confirm(question: Question) {
        if (asked.compareAndSet(question, null)) inOrder { perform(question.wish, question.mails) }
    }

    fun perform(wish: Wish) = inOrder {
        if (wish.rows.isEmpty()) return@inOrder
        val view = wish.view.folders.ifEmpty { actions.foldersOf(wish.rows) }
        val mails = if (wish.exact) wish.rows else actions.behind(wish.rows, wish.view.threaded, view)
        if (mails.isEmpty()) return@inOrder
        val count = mails.size
        val some = if (count == 1) "Diese Mail" else "${number(count)} Mails"
        val question = when {
            wish.doing == Doing.DELETE && actions.deletesForGood(mails) -> Question(
                wish.emptied?.let { "„${it.name}“ leeren?" } ?: "$some endgültig löschen?", if (count == 1) "Sie lässt sich danach nicht zurückholen." else if (wish.emptied == null) "Sie lassen sich danach nicht zurückholen." else "$some ${if (count == 1) "verschwindet" else "verschwinden"} endgültig.",
                "Endgültig löschen", true, wish, mails,
            )
            wish.emptied != null -> Question("Alle Mails in „${wish.emptied.name}“ löschen?", "$some ${if (count == 1) "kommt" else "kommen"} in den Papierkorb.", "Löschen", true, wish, mails)
            count >= MailActions.JOB_FROM -> Question("$some ${verb(wish.doing)}?", null, nameOf(wish.doing), wish.doing == Doing.DELETE, wish, mails)
            else -> null
        }
        if (question != null) asked.value = question else perform(wish, mails)
    }

    private suspend fun perform(wish: Wish, mails: List<Long>) {
        val forGood = wish.doing == Doing.DELETE && actions.deletesForGood(mails)
        val result = actions.perform(
            wish.doing, mails, wish.view.folders.ifEmpty { actions.foldersOf(wish.rows) }, wish.target, wish.wakeAt, conversation = wish.view.threaded && wish.rows.size == 1 && mails.size > 1,
        )
        if (wish.target != null) app.prefs.addTarget(wish.target)
        val receipt = result.receipt
        if (receipt != null) done.emit(Handled(wish.doing, wish.rows, wish.exact))
        when {
            result.withoutFolder && receipt == null ->
                messages.say(if (wish.doing == Doing.SPAM) "Das Konto hat keinen Spamordner. Du legst ihn im Browser fest." else "Das Konto hat keinen Archivordner. Du legst ihn im Browser fest.")
            receipt == null || wish.quiet -> Unit
            forGood -> messages.say(doneText(listOf(receipt.copy(doing = Doing.DELETE_FOR_GOOD))))
            else -> tell(receipt)
        }
    }

    /** Dieselbe Aktion noch einmal: Die Leiste zählt hoch, Rückgängig nimmt alles zurück. */
    private suspend fun tell(receipt: Receipt) {
        val before = messages.current.value?.receipts.orEmpty().takeIf { it.isNotEmpty() && it.last().goesWith(receipt) }.orEmpty()
        val all = before + receipt
        val text = if (receipt.doing == Doing.RETURNED_DONE && all.size == 1 && receipt.count == 1) ticked(receipt.mailIds.single()) else doneText(all)
        messages.show(Message(text, "Rückgängig", all) { undo(all) })
    }

    private fun Receipt.goesWith(other: Receipt) = doing == other.doing && folderName == other.folderName && wakeAt == other.wakeAt

    private suspend fun ticked(mailId: Long): String {
        val date = app.database.mails().byId(mailId)?.date ?: return "Abgehakt"
        val day = Instant.ofEpochMilli(date).atZone(ZoneId.systemDefault()).toLocalDate()
        return if (day == LocalDate.now()) "Abgehakt, steht jetzt bei heute" else "Abgehakt, steht jetzt beim ${DAY.format(day)}"
    }

    fun undo(receipts: List<Receipt>) = inOrder { for (receipt in receipts.asReversed()) actions.undo(receipt) }

    // Ganze Ordner

    fun readAll(folders: List<Long>) = inOrder {
        val unread = actions.allIn(folders, unreadOnly = true)
        if (unread.isEmpty()) return@inOrder messages.say("Hier ist schon alles gelesen")
        wishFor(Wish(Doing.READ, unread, SortView(folders), exact = true))
    }

    fun empty(folder: FolderEntity) = inOrder {
        val all = actions.allIn(listOf(folder.id))
        if (all.isEmpty()) return@inOrder messages.say("Dieser Ordner ist leer")
        wishFor(Wish(Doing.DELETE, all, SortView(listOf(folder.id)), exact = true, emptied = folder))
    }

    /** [line] ist schon belegt, deshalb hinten anstellen. */
    private fun wishFor(wish: Wish) = perform(wish)

    // Zurückgestelltes

    fun resnooze(item: SortSheet.Resnooze, wakeAt: Long) = inOrder {
        when {
            item.record != null -> tell(actions.resnooze(item.record, wakeAt))
            item.waiting != null -> {
                actions.changeWaitingSnooze(item.waiting, wakeAt)
                messages.say("Zurückgestellt bis ${shortMoment(wakeAt)}")
            }
        }
    }

    fun wake(item: SortSheet.Resnooze) = inOrder {
        when {
            item.record != null -> tell(actions.wake(item.record))
            item.waiting != null -> {
                val batch = app.database.outbox().byId(item.waiting)?.batch ?: return@inOrder
                actions.cancel(batch)
                messages.say("Zurückgeholt")
            }
        }
    }

    /** Stumm schaltet der Server, das geht nur mit Verbindung. */
    fun mute(folder: FolderEntity, until: Long?) {
        app.scope.launch {
            if (!app.sync.mute(folder.accountId, folder.path, until)) messages.say(if (app.link.offlineSince.value != null) NEEDS_CONNECTION else "Das hat der Server nicht übernommen")
            else messages.say(if (until == null) "„${folder.name}“ meldet sich wieder" else "„${folder.name}“ ist stumm bis ${shortMoment(until)}")
        }
    }

    private companion object {
        val DAY: DateTimeFormatter = DateTimeFormatter.ofPattern("dd.MM.")
    }
}
