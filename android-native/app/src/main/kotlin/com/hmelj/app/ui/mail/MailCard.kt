package com.hmelj.app.ui.mail

import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.mail.Conversation
import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.data.mail.MailDetails
import com.hmelj.app.data.mail.MailRow
import com.hmelj.app.data.mail.People
import com.hmelj.app.data.mail.SenderAuth
import com.hmelj.app.data.mail.SenderVerdict
import com.hmelj.app.data.net.ServerSettings
import com.hmelj.app.data.net.WirePerson
import com.hmelj.app.sync.LoadOutcome
import com.hmelj.app.sync.parsePeople
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.PersonAvatar
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.list.MailDates
import com.hmelj.app.ui.theme.HmeljTheme
import com.hmelj.app.ui.theme.tabular
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Was alle Mails einer Seite gemeinsam haben. */
class MailPage(
    val app: HmeljApplication,
    val people: People,
    /** Null: noch nie vom Server geholt. */
    val settings: ServerSettings?,
    val dates: MailDates,
    val view: BodyView,
    val offline: Boolean,
    val say: Say,
    val onLink: (Uri) -> Unit,
)

/** Unterscheidet „noch nicht gelesen“ von „gelesen und leer“. */
class Loaded<T>(val value: T)

@Composable
fun <T> Flow<T>.collectAsLoaded() = produceState<Loaded<T>?>(null, this) { collect { value = Loaded(it) } }

/** Eine zugeklappte Mail einer Unterhaltung. */
@Composable
fun FoldedMail(row: MailRow, page: MailPage, onOpen: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val weight = if (row.seen) FontWeight.Normal else FontWeight.Bold
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = "Aufklappen", onClick = onOpen).heightIn(min = 68.dp).padding(horizontal = 20.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        PersonAvatar(row.fromName, row.fromAddress)
        Column(Modifier.weight(1f)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(senderName(row, page.people), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium, fontWeight = weight, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (row.attachmentCount > 0) Icon(painterResource(R.drawable.ic_attachment), "Mit Anhang", Modifier.size(16.dp), tint = colors.onSurfaceVariant)
                Text(page.dates.time(row.date), style = MaterialTheme.typography.labelSmall.tabular(), fontWeight = FontWeight.Normal, color = colors.onSurfaceVariant)
            }
            Text(row.preview.ifBlank { "Kein Text" }, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

private fun senderName(row: MailRow, people: People) = if (people.isMe(row.fromAddress)) "Du" else row.sender

/**
 * Eine offene Mail: Absender, Anhänge, Hinweise, Text.
 *
 * @param inConversation Mit eigenen drei Punkten, Antippen des Absenders klappt sie zu.
 */
@Composable
fun OpenMail(
    row: MailRow, page: MailPage, inConversation: Boolean, onFold: () -> Unit, onFind: () -> Unit, onBrowser: () -> Unit,
    /** Was von den Hinweisen keinen Platz mehr hat und bei einer einzelnen Mail ins Menü der Seite gehört. */
    onExtras: (List<MenuEntry>) -> Unit,
    /** Nur diese eine Mail. */
    onDelete: () -> Unit,
) {
    val app = page.app
    val colors = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val body by remember(row.id) { app.mails.body(row.id) }.collectAsLoaded()
    val details by remember(row.id) { app.mails.details(row.id) }.collectAsLoaded()
    val attachments by remember(row.id) { app.mails.attachments(row.id) }.collectAsLoaded()
    var allImages by rememberSaveable { mutableStateOf(false) }
    var expanded by rememberSaveable { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    var leaving by rememberSaveable { mutableStateOf(false) }
    val html = body?.value
    val known = details?.value ?: MailDetails()
    val checked = page.settings?.senderAuthBadge != false
    val verdict = remember(row.fromName, row.fromAddress, known.headers.auth, page.people, checked) {
        if (checked) SenderVerdict.of(row.fromName, row.fromAddress, known.headers.auth, page.people) else SenderVerdict()
    }
    val images = remember(page.settings, row.fromAddress, allImages) { if (allImages) ImagePermission.ALL else ImagePermission.of(page.settings, row.fromAddress) }
    val blocked by produceState(0, html, images) { value = if (html == null) 0 else withContext(Dispatchers.Default) { MailDocument.blocked(html, images) } }

    KeepAnswersFresh(row.id, known, page)
    val outcome = loadMissing(app, row.id, missing = body != null && html == null)

    val hints = buildList {
        if (blocked > 0) add(Hint(R.drawable.ic_image, if (blocked == 1) "1 Bild nicht geladen" else "$blocked Bilder nicht geladen", "Anzeigen", "Bilder anzeigen") { if (page.offline) page.say(NEEDS_CONNECTION) else allImages = true })
        if (known.newsletter && page.settings?.unsubscribeButton != false) add(Hint(R.drawable.ic_mail, "Newsletter", "Abbestellen", "Newsletter abbestellen") { if (page.offline) page.say(NEEDS_CONNECTION) else leaving = true })
        if (known.wantsReceipt && !page.people.isMe(row.fromAddress)) {
            add(Hint(R.drawable.ic_receipt, "Der Absender möchte eine Lesebestätigung", "Senden", "Lesebestätigung senden") { sendReceipt(row.id, page) })
        }
    }
    // Bei einer verdächtigen Mail lädt die App nicht zum Antworten ein.
    val suspicious = verdict.failed || verdict.usualAddress != null
    val blocks = if (suspicious) hints.filter { it.icon == R.drawable.ic_image } else hints.take(MOST_HINTS)
    val domain = ImagePermission.domainOf(row.fromAddress)
    // „Immer fragen“ und „Nie“ gelten auch für vertraute Absender, dort hätte der Eintrag keine Wirkung.
    val canTrust = (blocked > 0 || allImages) && domain.isNotEmpty() && page.settings?.externalImages == "trusted"
    val extras = buildList {
        (hints - blocks.toSet()).forEach { add(MenuEntry(it.icon, it.menuLabel, onClick = it.onClick)) }
        // Wer trotzdem weiter Post bekommt, will es noch einmal versuchen.
        val left = known.left
        if (left != null && known.wayOut != null) add(MenuEntry(R.drawable.ic_mail, "Noch einmal abbestellen", leftLine(left)) { if (page.offline) page.say(NEEDS_CONNECTION) else leaving = true })
        if (canTrust) {
            add(
                MenuEntry(R.drawable.ic_image, "Bilder von $domain immer laden") {
                    if (page.offline) return@MenuEntry page.say(NEEDS_CONNECTION)
                    scope.launch { if (trustDomain(app, page.settings, domain)) allImages = false else page.say("Das hat nicht geklappt. Versuche es später noch einmal.") }
                },
            )
        }
    }
    SideEffect { onExtras(extras) }

    Column(Modifier.fillMaxWidth().padding(bottom = 20.dp)) {
        val to = remember(row.recipients, details) { known.to.ifEmpty { parsePeople(row.recipients) } }
        val shownTo = if (page.people.isMe(row.fromAddress) || !inConversation) to else to + known.cc
        // Die Symbole stehen unter denen der Kopfleiste.
        Row(Modifier.padding(start = 20.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier.weight(1f).padding(end = 8.dp).clickable(role = Role.Button, onClickLabel = if (inConversation) "Zuklappen" else "Empfänger und Prüfung") { if (inConversation) onFold() else expanded = !expanded }.padding(vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                PersonAvatar(row.fromName, row.fromAddress)
                Column(Modifier.weight(1f)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            senderName(row, page.people), Modifier.weight(1f, fill = false), style = MaterialTheme.typography.titleMedium, color = colors.onSurface,
                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                        if (verdict.genuine) Icon(painterResource(R.drawable.ic_shield), "Absender geprüft", Modifier.size(16.dp), tint = HmeljTheme.colors.ok)
                        if (known.priority == "high") Icon(painterResource(R.drawable.ic_arrow_up), "Hohe Priorität", Modifier.size(16.dp), tint = colors.onSurface)
                        if (known.priority == "low") Icon(painterResource(R.drawable.ic_arrow_down), "Niedrige Priorität", Modifier.size(16.dp), tint = colors.onSurfaceVariant)
                    }
                    val line = MaterialTheme.typography.bodySmall.tabular()
                    val recipients = @Composable { modifier: Modifier ->
                        Text(Conversation.recipients(shownTo, page.people), modifier, style = line, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    // Die Zeit bleibt immer ganz. Bei großer Schrift braucht sie dafür eine eigene Zeile.
                    if (LocalDensity.current.fontScale >= 1.3f) {
                        recipients(Modifier)
                        Text(page.dates.full(row.date), style = line, color = colors.onSurfaceVariant)
                    } else {
                        Row {
                            recipients(Modifier.weight(1f, fill = false))
                            Text(" · ${page.dates.full(row.date)}", style = line, color = colors.onSurfaceVariant, maxLines = 1)
                        }
                    }
                }
            }
            IconAction(
                R.drawable.ic_chevron_down, if (expanded) "Empfänger und Prüfung ausblenden" else "Empfänger und Prüfung zeigen", { expanded = !expanded },
                iconModifier = Modifier.rotate(if (expanded) 180f else 0f), tint = colors.onSurfaceVariant,
            )
            if (inConversation) {
                Box {
                    IconAction(R.drawable.ic_more, "Nur diese Mail", { menu = true }, iconModifier = Modifier.rotate(90f), tint = colors.onSurfaceVariant)
                    HmeljMenu(
                        menu, { menu = false },
                        listOf(
                            MenuEntry(R.drawable.ic_reply, "Antworten") { page.app.outgoing.reply(row.id, all = false) },
                            MenuEntry(R.drawable.ic_reply_all, "Allen antworten") { page.app.outgoing.reply(row.id, all = true) },
                            MenuEntry(R.drawable.ic_forward, "Weiterleiten") { page.app.outgoing.forward(row.id) },
                            MenuEntry(R.drawable.ic_trash, "Löschen") { onDelete() },
                            MenuEntry(R.drawable.ic_search, "In dieser Mail suchen", onClick = onFind),
                        ) + extras + listOf(null, browserEntry(page, onBrowser)),
                    )
                }
            }
        }
        Column(Modifier.padding(horizontal = 20.dp)) {
            if (expanded) People(row, known, to, page, checked)
            if (verdict.failed) Warning("Der Absender ist nicht echt bestätigt. Sei vorsichtig mit Links und Anhängen.")
            verdict.usualAddress?.let { usual ->
                Warning("Der Name passt nicht zur Adresse. Sonst schreibt dir diese Person von $usual.", "Absender ist in Ordnung") {
                    if (page.offline) return@Warning page.say(NEEDS_CONNECTION)
                    scope.launch { if (!app.sync.trustSender(row.fromAddress)) page.say("Das hat nicht geklappt. Versuche es später noch einmal.") }
                }
            }
        }
        attachments?.value?.ifEmpty { null }?.let { Attachments(app, it, page.say, Modifier.padding(top = 14.dp)) }
        Column(Modifier.padding(horizontal = 20.dp)) {
            known.invited?.let { InvitationCard(row.id, it, known.pending, page) }
            blocks.forEach { HintBlock(it) }
            Box(Modifier.padding(top = 18.dp)) {
                when {
                    body == null -> Unit
                    html == null -> MissingBody(page.offline, outcome)
                    (html.isBlank() || html == "<pre></pre>") && attachments?.value.isNullOrEmpty() -> Text("Diese Mail hat keinen Text.", style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
                    else -> MailBody(html, images, view = page.view, inlineImage = { inlineImage(app, row.id, it) }, onLink = page.onLink)
                }
            }
        }
    }
    known.wayOut?.let { way -> if (leaving) LeaveDialog(row.id, way, known.left, page) { leaving = false } }
}

fun browserEntry(page: MailPage, onBrowser: () -> Unit) =
    MenuEntry(R.drawable.ic_globe, "Im Browser öffnen", if (page.offline) NEEDS_CONNECTION else "Drucken, Kopfzeilen, EML", onBrowser)

/** Fehlt der Text, kommt er vor allen anderen dran, und sobald der Server wieder antwortet. Gibt zurück, woran es zuletzt lag. */
@Composable
private fun loadMissing(app: HmeljApplication, mailId: Long, missing: Boolean): LoadOutcome? {
    var last by remember(mailId) { mutableStateOf<LoadOutcome?>(null) }
    val offline by app.link.offlineSince.collectAsStateWithLifecycle()
    LaunchedEffect(mailId, missing, offline == null) {
        while (missing) {
            last = app.content.loadNow(mailId)
            delay(if (last == LoadOutcome.FAILED) FAILED_RETRY_MS else RETRY_MS)
        }
    }
    return last
}

/** Fragt die Webansicht auf ihrem eigenen Thread, deshalb darf es dauern. */
fun inlineImage(app: HmeljApplication, mailId: Long, contentId: String): InlineImage? {
    val image = runBlocking { app.content.inlineImage(mailId, contentId) } ?: return null
    val file = File(image.storedPath ?: return null)
    return if (file.exists()) InlineImage(image.mimeType, file::inputStream) else null
}

private suspend fun trustDomain(app: HmeljApplication, settings: ServerSettings, domain: String): Boolean =
    app.sync.changeSettings(JsonObject(mapOf("trustedDomains" to JsonArray((settings.trustedDomains + domain).distinct().map(::JsonPrimitive)))))

/** Alle Beteiligten und was der Mailserver zur Echtheit sagt. */
@Composable
private fun People(row: MailRow, details: MailDetails, to: List<WirePerson>, page: MailPage, checked: Boolean) {
    SelectionContainer {
        Column(
            Modifier.padding(top = 10.dp).fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainerHighest, MaterialTheme.shapes.small).padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Fact("Von", listOf(WirePerson(row.fromName, row.fromAddress)))
            if (details.replyTo.any { !it.address.equals(row.fromAddress, ignoreCase = true) }) Fact("Antwort an", details.replyTo)
            Fact("An", to)
            Fact("Cc", details.cc)
            Fact("Bcc", details.bcc)
            if (checked) details.headers.auth?.let { Fact("Prüfung", spoken(it)) }
        }
    }
}

@Composable
private fun Fact(label: String, people: List<WirePerson>) {
    if (people.isEmpty()) return
    Fact(label, people.joinToString("\n") { person -> listOf(person.name.orEmpty(), person.address.orEmpty()).filter { it.isNotBlank() }.distinct().joinToString(", ") })
}

@Composable
private fun Fact(label: String, text: String) {
    Column {
        Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurface)
    }
}

private fun spoken(auth: SenderAuth): String {
    val verdict = when (auth.verdict) {
        "pass" -> "Der Absender ist echt."
        "fail" -> "Der Absender ist nicht echt bestätigt."
        "partial" -> "Der Absender ist nur zum Teil bestätigt."
        else -> "Der Mailserver hat den Absender nicht geprüft."
    }
    val parts = listOfNotNull(
        auth.spf?.let { "SPF ${result(it)}" }, auth.dkim?.let { "DKIM ${result(it)}" + auth.dkimDomain?.ifBlank { null }?.let { domain -> " ($domain)" }.orEmpty() }, auth.dmarc?.let { "DMARC ${result(it)}" },
    )
    return listOf(verdict, parts.joinToString()).filter { it.isNotEmpty() }.joinToString("\n")
}

private fun result(value: String) = when (value.lowercase()) {
    "pass" -> "bestanden"
    "fail", "softfail" -> "nicht bestanden"
    else -> "ohne Ergebnis"
}

private class Hint(val icon: Int, val text: String, val button: String, val menuLabel: String, val onClick: () -> Unit)

@Composable
private fun HintBlock(hint: Hint) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.padding(top = 12.dp).fillMaxWidth().heightIn(min = 48.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.small).padding(start = 14.dp, end = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(hint.icon), contentDescription = null, Modifier.size(20.dp), tint = colors.onSurfaceVariant)
        Text(hint.text, Modifier.weight(1f).padding(vertical = 8.dp), style = MaterialTheme.typography.bodyMedium.tabular(), color = colors.onSurface)
        TextButton(onClick = hint.onClick) { Text(hint.button, style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) }
    }
}

@Composable
private fun Warning(text: String, button: String? = null, onClick: () -> Unit = {}) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.padding(top = 12.dp).fillMaxWidth().heightIn(min = 48.dp).background(colors.errorContainer, MaterialTheme.shapes.small)
            .padding(start = 14.dp, top = 12.dp, end = 14.dp, bottom = if (button == null) 12.dp else 4.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(painterResource(R.drawable.ic_alert), contentDescription = "Warnung", Modifier.size(20.dp), tint = colors.error)
        Column {
            Text(text, style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
            if (button != null) TextAction(button, onClick)
        }
    }
}

@Composable
private fun MissingBody(offline: Boolean, outcome: LoadOutcome?) {
    val colors = MaterialTheme.colorScheme
    var late by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(offline, outcome) {
        if (!offline && (outcome == null || outcome == LoadOutcome.DONE)) delay(HINT_AFTER_MS)
        late = true
    }
    if (!late) {
        return Column(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            for (width in listOf(1f, .92f, .6f)) {
                Box(Modifier.fillMaxWidth(width).height(14.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.extraSmall))
            }
        }
    }
    val unreadable = outcome == LoadOutcome.FAILED
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 56.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(painterResource(if (unreadable) R.drawable.ic_alert else R.drawable.ic_wifi_off), contentDescription = null, Modifier.size(40.dp), tint = colors.onSurfaceVariant)
        Text(
            if (unreadable) "Der Server kann diese Mail gerade nicht lesen" else "Der Text ist noch nicht auf dem Handy", Modifier.padding(top = 16.dp),
            style = MaterialTheme.typography.titleLarge, color = colors.onSurface, textAlign = TextAlign.Center,
        )
        Text(
            when {
                unreadable -> "Die App versucht es weiter. Vielleicht zeigt sie der Browser."
                outcome == LoadOutcome.FULL -> "Das Handy ist fast voll. Schaffe Platz, dann lädt er von selbst."
                else -> "Er lädt, sobald der Server wieder da ist. Archivieren und Verschieben geht trotzdem."
            },
            Modifier.padding(top = 6.dp), style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant, textAlign = TextAlign.Center,
        )
    }
}

const val NEEDS_CONNECTION = "Dafür brauchst du eine Verbindung"
private const val MOST_HINTS = 2
private const val RETRY_MS = 5_000L
private const val FAILED_RETRY_MS = 60_000L
private const val HINT_AFTER_MS = 10_000L
