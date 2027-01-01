package com.hmelj.app.ui.mail

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.actions.Doing
import com.hmelj.app.data.compose.Mailto
import com.hmelj.app.data.compose.startedReplies
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.MailPlace
import com.hmelj.app.data.mail.Conversation
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.People
import com.hmelj.app.data.net.WirePerson
import com.hmelj.app.data.session.AfterRemoval
import com.hmelj.app.sync.parsePeople
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.list.BarAction
import com.hmelj.app.ui.list.MailDates
import com.hmelj.app.ui.list.serverSettings
import com.hmelj.app.ui.settings.ReadMark
import com.hmelj.app.ui.sort.MessageBar
import com.hmelj.app.ui.sort.Situation
import com.hmelj.app.ui.sort.SortSheet
import com.hmelj.app.ui.sort.SortView
import com.hmelj.app.ui.sort.Wish
import com.hmelj.app.ui.theme.HmeljTheme
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** Eine Mail, oder die Unterhaltung, zu der sie gehört, wenn der Nutzer das am Server so eingestellt hat. */
@Composable
fun MailScreen(
    mailId: Long,
    /** Die Ansicht, aus der sie geöffnet wurde. Null aus Suche und Benachrichtigung. */
    list: MailListSpec?,
    app: HmeljApplication, onBack: () -> Unit, onNext: (Long) -> Unit,
    /** Nur hineinsehen: Zurückgestelltes bleibt ungelesen, damit es beim Zurückkommen auffällt. */
    peeking: Boolean = false,
) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val say = remember { Say { text, action, onAction -> app.messages.say(text, action, onAction) } }
    val settings by remember { serverSettings(app) }.collectAsLoaded()
    val people by remember { knownPeople(app) }.collectAsLoaded()
    val offlineSince by app.link.offlineSince.collectAsStateWithLifecycle()
    val textSize by app.prefs.textSize.collectAsStateWithLifecycle()
    var original by rememberSaveable { mutableStateOf(!app.prefs.darkenMails.value) }
    // Welche Mail gerade durchsucht wird.
    var finding by rememberSaveable { mutableStateOf<Long?>(null) }

    val known = settings
    val threaded = known?.value?.conversationView == true
    var wasTrash by rememberSaveable { mutableStateOf<Boolean?>(null) }
    val rows by produceState<List<MailRow>?>(null, mailId, threaded, known == null) {
        if (known == null) return@produceState
        val trash = wasTrash ?: app.sorter.situation(listOf(mailId), SortView()).trash.also { wasTrash = it }
        // Ist die letzte Mail gerade weggeräumt, schließt sich die Seite. Bis dahin bleibt stehen, was da war.
        app.mails.conversation(mailId, threaded, hideTrashed = !trash).collect { if (it.isNotEmpty() || value.isNullOrEmpty()) value = it }
    }
    val view = remember(list, threaded) { list?.let(SortView::of) ?: SortView(threaded = threaded) }
    val back by rememberUpdatedState(onBack)
    val next by rememberUpdatedState(onNext)
    val count by rememberUpdatedState(rows?.size ?: 1)
    LaunchedEffect(mailId, list) {
        // Vorher nachsehen: Danach steht die Mail nicht mehr in der Liste.
        app.sorter.handled.collect { handled ->
            if (handled.single && count > 1) return@collect
            if (handled.rows.none { id -> id == mailId || (handled.single && rows?.singleOrNull()?.id == id) }) return@collect
            if (handled.doing == Doing.UNREAD) return@collect back()
            if (!handled.removes) return@collect
            val following = if (list != null && app.prefs.afterRemoval.value == AfterRemoval.NEXT) app.mails.following(mailId, list) else null
            if (following != null) next(following) else back()
        }
    }

    val page = MailPage(
        app, people?.value ?: People(), known?.value, remember(LocalDate.now()) { MailDates(LocalDate.now(), ZoneId.systemDefault()) }, BodyView(textSize, original && isSystemInDarkTheme()),
        offline = offlineSince != null, say = say,
        onLink = { uri ->
            val letter = Mailto.parse(uri.toString())
            if (letter != null) app.outgoing.write(letter, rows?.firstOrNull()?.accountId) else openLink(context, uri, say)
        },
    )
    val shown = rows?.takeIf { people != null }
    LaunchedEffect(mailId) { app.push.notifier.remove(mailId) }
    val found = finding?.let { id -> shown?.firstOrNull { it.id == id } }
    if (found != null) {
        BackHandler { finding = null }
        return FindInMail(found, page, onClose = { finding = null })
    }
    Column(Modifier.fillMaxSize().background(colors.surfaceContainerLow).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        when {
            shown == null -> TopBar(onBack) {}
            shown.isEmpty() -> {
                TopBar(onBack) {}
                Gone()
            }
            else -> Mails(mailId, shown, page, view, peeking, onBack, onOriginal = { original = !original }, onFind = { finding = it })
        }
    }
}

@Composable
private fun TopBar(onBack: () -> Unit, actions: @Composable () -> Unit) {
    Row(
        Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top)).padding(horizontal = 6.dp).heightIn(min = 60.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        IconAction(R.drawable.ic_arrow_left, "Zurück", onBack)
        Spacer(Modifier.weight(1f))
        actions()
    }
}

@Composable
private fun Gone() {
    Text(
        "Diese Mail gibt es nicht mehr. Sie wurde gelöscht oder liegt in einem anderen Konto.", Modifier.padding(horizontal = 20.dp, vertical = 32.dp),
        style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun ColumnScope.Mails(mailId: Long, rows: List<MailRow>, page: MailPage, view: SortView, peeking: Boolean, onBack: () -> Unit, onOriginal: () -> Unit, onFind: (Long) -> Unit) {
    val app = page.app
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val conversation = rows.size > 1
    val expandAll = page.settings?.conversationExpandAll == true
    // Beim Öffnen festgelegt: Gelesen zu werden klappt keine Mail wieder zu.
    val atStart = rememberSaveable { Conversation.openAtStart(rows, mailId, expandAll).toLongArray() }
    var toggled by rememberSaveable { mutableStateOf(longArrayOf()) }
    var unfolded by rememberSaveable { mutableStateOf(expandAll) }
    val isOpen: (Long) -> Boolean = { !conversation || (it in atStart) != (it in toggled) }
    val toggle: (Long) -> Unit = { id -> toggled = if (id in toggled) toggled.filter { it != id }.toLongArray() else toggled + id }
    // Aus einer Benachrichtigung oder der Suche steht die gemeinte Mail im Bild, sonst die neueste ungelesene.
    val focus = rememberSaveable { if (rows.last().seen || rows.last().id == mailId) mailId else rows.last().id }
    val main = rows.firstOrNull { it.id == focus } ?: rows.last()
    val newest = rows.last()

    val details by remember(newest.id) { app.mails.details(newest.id) }.collectAsLoaded()
    val places by remember(main.id) { app.mails.places(main.id) }.collectAsLoaded()
    val toAll = remember(newest, details, page.people) {
        val known = details?.value
        Conversation.repliesToAll(WirePerson(newest.fromName, newest.fromAddress), known?.to ?: parsePeople(newest.recipients), known?.cc.orEmpty(), page.people)
    }
    var menu by remember { mutableStateOf(false) }
    var sizes by rememberSaveable { mutableStateOf(false) }
    var replying by rememberSaveable { mutableStateOf(false) }
    var extras by remember { mutableStateOf(emptyList<MenuEntry>()) }
    val dark = isSystemInDarkTheme()
    val scope = rememberCoroutineScope()
    val browse: (Long) -> Unit = { id ->
        scope.launch { openInBrowser(context, app, app.mails.places(id).first().firstOrNull(), page) }
    }

    val sorter = app.sorter
    // Ist die geöffnete Mail einer Unterhaltung schon weg, steht die neueste übrige für alle.
    val anchor = if (rows.any { it.id == mailId }) mailId else newest.id
    val lying by produceState<Set<Long>?>(null, anchor) {
        app.database.invalidationTracker.createFlow("mail_address", "overlay", "overlay_place").conflate().collect { value = app.actions.foldersOf(listOf(anchor)) }
    }
    val place by produceState(Situation(), anchor, view, lying) { value = sorter.situation(listOf(anchor), view) }
    val moved = movedElsewhere(app, mailId, lying.takeIf { anchor == mailId })
    val gone = moved == Moved.GONE
    val act: (Doing) -> Unit = { sorter.perform(Wish(it, listOf(anchor), view)) }

    // Öffnen markiert als gelesen, so wie es am Server eingestellt ist. Wer vorher geht, hat sie nicht gelesen.
    val opened = rows.filter { !it.seen && isOpen(it.id) }.map { it.id }
    val mark = ReadMark.of(page.settings?.autoMarkRead ?: "delay", page.settings?.autoMarkReadDelay ?: 2.0)
    LaunchedEffect(opened, mark) {
        if (opened.isEmpty() || peeking || mark == ReadMark.ByHand) return@LaunchedEffect
        if (mark is ReadMark.After) delay((mark.seconds * 1000).toLong())
        sorter.perform(Wish(Doing.READ, opened, view, quiet = true, exact = true))
    }

    TopBar(onBack) {
        val flagged = rows.any { it.flagged }
        IconAction(
            if (flagged) R.drawable.ic_star_filled else R.drawable.ic_star, if (flagged) "Markierung entfernen" else "Markieren",
            {
                if (flagged) sorter.perform(Wish(Doing.UNSTAR, rows.filter { it.flagged }.map { it.id }, view, quiet = true, exact = true))
                else sorter.perform(Wish(Doing.STAR, listOf(anchor), view, quiet = true))
            },
            tint = if (flagged) HmeljTheme.colors.star else colors.onSurface,
        )
        Box {
            IconAction(R.drawable.ic_more, "Mehr", { menu = true }, iconModifier = Modifier.rotate(90f))
            HmeljMenu(
                menu, { menu = false },
                listOfNotNull(
                    MenuEntry(R.drawable.ic_move, "Verschieben") { sorter.chooseFolder(listOf(anchor), view) }.takeUnless { gone },
                    MenuEntry(R.drawable.ic_unread, "Als ungelesen markieren") { sorter.perform(Wish(Doing.UNREAD, listOf(anchor), view, quiet = true)) }.takeUnless { gone },
                    when {
                        gone -> null
                        place.spam -> MenuEntry(R.drawable.ic_inbox, "Kein Spam") { act(Doing.NOT_SPAM) }
                        place.drafts || place.sent -> null
                        else -> MenuEntry(R.drawable.ic_spam, "Als Spam melden") { act(Doing.SPAM) }
                    },
                    MenuEntry(R.drawable.ic_search, "In der Mail suchen") { onFind(if (isOpen(main.id)) main.id else newest.id) },
                    MenuEntry(R.drawable.ic_text_size, "Textgröße") { sizes = true },
                    MenuEntry(R.drawable.ic_sun, if (page.view.original) "Abdunkeln" else "Original zeigen", onClick = onOriginal).takeIf { dark },
                ) + extras + listOf(null, browserEntry(page) { browse(main.id) }),
            )
        }
    }
    Box(Modifier.weight(1f)) {
        val scroll = rememberScrollState()
        var focusY by remember { mutableIntStateOf(0) }
        if (conversation) KeepInView(scroll) { focusY } else KeepInView(scroll) { 0 }
        Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(top = 4.dp)) {
            moved?.let { MovedNotice(it) }
            Subject(rows.last().subject.ifBlank { rows.first().subject })
            if (conversation) {
                Text(
                    Conversation.summary(rows, page.people), Modifier.padding(start = 20.dp, end = 20.dp, bottom = 12.dp),
                    style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                )
                HorizontalDivider(color = colors.outlineVariant)
            }
            val hidden = if (unfolded) emptySet() else Conversation.hidden(rows, isOpen)
            val firstHidden = rows.firstOrNull { it.id in hidden }?.id
            for (row in rows) {
                if (row.id in hidden) {
                    if (row.id == firstHidden) {
                        Text(
                            "${hidden.size} weitere Mails zeigen",
                            Modifier.fillMaxWidth().clickable(role = Role.Button) { unfolded = true }.padding(horizontal = 20.dp, vertical = 16.dp),
                            style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer,
                        )
                        HorizontalDivider(color = colors.outlineVariant)
                    }
                    continue
                }
                key(row.id) {
                    Column(if (row.id == focus) Modifier.onPlaced { focusY = it.positionInParent().y.toInt() } else Modifier) {
                        if (isOpen(row.id)) {
                            if (conversation) Spacer(Modifier.padding(top = 10.dp))
                            OpenMail(
                                row, page, inConversation = conversation, onFold = { toggle(row.id) }, onFind = { onFind(row.id) }, onBrowser = { browse(row.id) },
                                onExtras = { if (!conversation) extras = it }, onDelete = { sorter.perform(Wish(Doing.DELETE, listOf(row.id), view, exact = true)) },
                            )
                        } else {
                            FoldedMail(row, page) { toggle(row.id) }
                        }
                        if (conversation && row.id != rows.last().id) HorizontalDivider(color = colors.outlineVariant)
                    }
                }
            }
            Spacer(Modifier.padding(top = 24.dp))
        }
        MessageBar(app.messages, Modifier.align(Alignment.BottomCenter))
    }
    val started by remember { startedReplies(app.database) }.collectAsStateWithLifecycle(emptyMap())
    rows.firstNotNullOfOrNull { started[it.id] }?.let { reply ->
        HorizontalDivider(color = colors.outlineVariant)
        StartedReplyLine { if (reply.draftId != null) app.outgoing.edit(reply.draftId) else reply.mailId?.let { app.outgoing.openDraft(it) } }
    }
    HorizontalDivider(color = colors.outlineVariant)
    ActionBar(
        toAll, onReply = { if (place.drafts) app.outgoing.openDraft(newest.id) else app.outgoing.reply(newest.id, toAll) }, onOther = { replying = true }, draft = place.drafts,
        actions =
        listOfNotNull(
            when {
                gone -> null
                place.archive -> BarAction(R.drawable.ic_inbox, "Zurück in den Posteingang") { act(Doing.UNARCHIVE) }
                place.spam -> BarAction(R.drawable.ic_inbox, "Kein Spam") { act(Doing.NOT_SPAM) }
                place.drafts -> null
                else -> BarAction(R.drawable.ic_archive, "Archivieren") { act(Doing.ARCHIVE) }
            },
            BarAction(R.drawable.ic_snooze, "Zurückstellen") { sorter.show(SortSheet.Snooze(listOf(anchor), view)) }.takeUnless { gone || place.drafts || place.trash || place.spam || peeking },
            BarAction(R.drawable.ic_trash, if (place.trash) "Endgültig löschen" else "Löschen") { act(Doing.DELETE) }.takeUnless { gone },
        ),
        modifier = Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)),
    )
    if (sizes) TextSizeDialog(page.view.textSize, app.prefs::setTextSize) { sizes = false }
    if (replying) {
        ReplySheet(
            { replying = false },
            listOfNotNull(
                MenuEntry(R.drawable.ic_reply, "Antworten") { app.outgoing.reply(newest.id, all = false, sure = toAll) },
                MenuEntry(R.drawable.ic_reply_all, "Allen antworten") { app.outgoing.reply(newest.id, all = true) }.takeIf { toAll },
                MenuEntry(R.drawable.ic_forward, "Weiterleiten") { app.outgoing.forward(newest.id) },
            ),
        )
    }
}

/** Wohin eine offene Mail ohne Zutun des Nutzers geraten ist. */
private class Moved(val title: String, val text: String) {
    companion object {
        val GONE = Moved("Inzwischen gelöscht", "Diese Mail gibt es am Server nicht mehr. Hier siehst du, was noch auf dem Handy liegt.")
    }
}

/** Was mit der offenen Mail auf einem anderen Gerät geschehen ist. Null: nichts. [lying] sind ihre Ordner. */
@Composable
private fun movedElsewhere(app: HmeljApplication, mailId: Long, lying: Set<Long>?): Moved? {
    var first by rememberSaveable(mailId) { mutableStateOf<LongArray?>(null) }
    return produceState<Moved?>(null, mailId, lying) {
        val now = lying ?: return@produceState
        val before = first ?: now.toLongArray().also { first = it }
        value = if (before.isEmpty() || now.any { it in before }) null else {
            // Ein Umzug kommt manchmal in zwei Schritten an. Und nach eigenem Wegräumen schließt sich die Seite gerade.
            delay(MOVED_AFTER_MS)
            val folder = app.database.folders().observeAll().first().firstOrNull { it.id in now }
            when {
                folder == null -> Moved.GONE
                folder.role == FolderRole.TRASH -> Moved("Inzwischen gelöscht", "Diese Mail liegt jetzt im Papierkorb.")
                else -> Moved("Inzwischen verschoben", "Diese Mail liegt jetzt in „${folder.name}“.")
            }
        }
    }.value
}

@Composable
private fun MovedNotice(moved: Moved) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.padding(start = 20.dp, end = 20.dp, bottom = 14.dp).fillMaxWidth().background(colors.surfaceContainerHighest, MaterialTheme.shapes.small).padding(14.dp)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(painterResource(R.drawable.ic_move), contentDescription = null, Modifier.size(20.dp), tint = colors.onSurfaceVariant)
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(moved.title, style = MaterialTheme.typography.titleMedium, color = colors.onSurface)
            Text(moved.text, style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
        }
    }
}

/**
 * Hält [target] oben im Bild, solange die Texte darüber noch wachsen, oder nach dem Drehen
 * und Zurückkommen die alte Stelle. Sobald der Nutzer selbst rollt, gilt nur noch er.
 */
@Composable
private fun KeepInView(scroll: ScrollState, target: () -> Int) {
    var left by rememberSaveable { mutableIntStateOf(-1) }
    var own by remember { mutableStateOf(false) }
    LaunchedEffect(scroll) { scroll.interactionSource.interactions.collect { if (it is DragInteraction.Start) own = true } }
    LaunchedEffect(scroll) {
        snapshotFlow { Triple(own, scroll.value, scroll.maxValue to target()) }.collect { (rolled, now, _) ->
            if (rolled) {
                left = now
            } else {
                val wanted = (if (left >= 0) left else target()).coerceAtMost(scroll.maxValue)
                if (wanted != now) scroll.scrollTo(wanted)
            }
        }
    }
}

/** Höchstens vier Zeilen, Antippen zeigt den ganzen Betreff. */
@Composable
private fun Subject(subject: String) {
    var whole by rememberSaveable { mutableStateOf(false) }
    var cut by remember { mutableStateOf(false) }
    Text(
        subject.ifBlank { "Kein Betreff" },
        Modifier.then(if (cut || whole) Modifier.clickable(onClickLabel = if (whole) "Kürzen" else "Ganz zeigen") { whole = !whole } else Modifier)
            .padding(start = 20.dp, end = 20.dp, bottom = 12.dp).semantics { heading() },
        style = MaterialTheme.typography.headlineSmall, color = MaterialTheme.colorScheme.onSurface,
        maxLines = if (whole) Int.MAX_VALUE else SUBJECT_LINES, overflow = TextOverflow.Ellipsis, onTextLayout = { cut = it.hasVisualOverflow },
    )
}

private fun openLink(context: Context, url: Uri, say: Say) {
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        say("Keine App auf dem Handy öffnet diesen Link")
    }
}

private fun openInBrowser(context: Context, app: HmeljApplication, place: MailPlace?, page: MailPage) {
    if (page.offline) return page.say(NEEDS_CONNECTION)
    val server = Uri.parse(app.sessions.session.value?.server ?: return)
    val address = server.buildUpon()
    if (place != null) address.appendQueryParameter("msgAccount", place.accountId).appendQueryParameter("msgFolder", place.path).appendQueryParameter("msgUid", place.uid)
    openLink(context, address.build(), page.say)
}

private const val SUBJECT_LINES = 4
private const val MOVED_AFTER_MS = 1_500L
