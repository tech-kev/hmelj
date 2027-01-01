package com.hmelj.app.ui.compose

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.text.KeyboardOptions
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.compose.Identities
import com.hmelj.app.data.compose.SendTimes
import com.hmelj.app.data.compose.WireIdentity
import com.hmelj.app.data.compose.WireSignature
import com.hmelj.app.data.compose.WireTemplate
import com.hmelj.app.ui.BrowserPage
import com.hmelj.app.ui.list.Chip
import com.hmelj.app.ui.openServer
import com.hmelj.app.ui.sort.DialogButton
import com.hmelj.app.ui.sort.PickMoment
import com.hmelj.app.ui.sort.Sheet
import com.hmelj.app.ui.sort.SheetTitle
import com.hmelj.app.ui.sort.TimeLine
import com.hmelj.app.ui.sort.longMoment
import com.hmelj.app.ui.sort.shortMoment
import java.time.ZonedDateTime

/** Rückfragen rund ums Schreiben. Liegen über jeder Seite, damit sie überall gleich sind. */
@Composable
fun ComposeOverlay(app: HmeljApplication) {
    val outgoing = app.outgoing
    val asking by outgoing.asking.collectAsStateWithLifecycle()
    val offline by app.link.offlineSince.collectAsStateWithLifecycle()
    val context = LocalContext.current
    when (val ask = asking) {
        is ComposeAsk.ReplyWho -> Ask(
            "Nur dem Absender antworten?",
            if (ask.others.size == 1) "Die Mail ging auch an ${ask.others.single()}." else "Die Mail ging auch an ${ask.others.take(3).joinToString()}${if (ask.others.size > 3) " und ${ask.others.size - 3} weitere" else ""}.",
            listOf("Allen antworten" to { outgoing.reply(ask.mailId, all = true) }, "Nur dem Absender" to { outgoing.reply(ask.mailId, all = false, sure = true) }), outgoing::closeAsk,
        )
        is ComposeAsk.UnknownOthers -> Ask(
            "Wem sie noch ging, fehlt hier", "Diese Mail ist noch nicht ganz auf dem Handy. Ohne Verbindung kennt hmelj die anderen Empfänger nicht. Allen antworten geht, sobald der Server antwortet.",
            listOf("Nur dem Absender antworten" to { outgoing.reply(ask.mailId, all = false, sure = true) }), outgoing::closeAsk,
        )
        is ComposeAsk.LosesFormatting -> AskPlain("Dieser Entwurf", "", app, { outgoing.openDraft(ask.mailId, plain = true) })
        is ComposeAsk.LosesHere -> AskPlain("Dieser Entwurf", "", app, { outgoing.edit(ask.draftId, plain = true) })
        is ComposeAsk.LosesPlanned -> AskPlain("Diese Mail", " Bis du dich entscheidest, bleibt sie geplant.", app, { outgoing.editScheduled(ask.item, open = true, plain = true) })
        is ComposeAsk.NewTime -> LaterSheet(
            ask.subject.ifBlank { "Kein Betreff" }, "Geht bisher ${longMoment(ask.sendAt)} raus.", outgoing::closeAsk, current = ask.sendAt,
        ) { at -> if (ask.draftId != null) outgoing.newTime(ask.draftId, at) else outgoing.newTime(ask.serverId!!, at) }
        null -> Unit
    }
}

/** Der Editor kennt ihre Formatierung nicht. Ohne Zustimmung bleibt alles, wie es ist. */
@Composable
private fun AskPlain(what: String, more: String, app: HmeljApplication, onPlain: () -> Unit) {
    val context = LocalContext.current
    Ask(
        "$what ist aufwendig gestaltet", "Tabellen, Farben oder Bilder im Text kann die App nicht bearbeiten. Hier bliebe nur einfacher Text übrig.$more",
        listOf("Im Browser öffnen" to { openServer(context, app, BrowserPage.START) }, "Als einfachen Text öffnen" to onPlain), app.outgoing::closeAsk,
    )
}

/** Eine Frage mit mehreren Antworten untereinander, dazu „Abbrechen“. */
@Composable
fun Ask(title: String, text: String?, answers: List<Pair<String, () -> Unit>>, onClose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = text?.let { { Text(it, Modifier.verticalScroll(rememberScrollState()), style = MaterialTheme.typography.bodyLarge) } },
        confirmButton = {
            Column(horizontalAlignment = Alignment.End) {
                for ((label, act) in answers) DialogButton(label) { onClose(); act() }
                DialogButton("Abbrechen", onClick = onClose)
            }
        },
        containerColor = colors.surfaceContainerLow,
    )
}

/** „Später senden“ und „Zeit ändern“. */
@Composable
fun LaterSheet(title: String, text: String?, onClose: () -> Unit, current: Long? = null, onTime: (Long) -> Unit) {
    var picking by rememberSaveable { mutableStateOf(false) }
    Sheet(onClose) { leave ->
        Column(Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle(title, text)
            val choices = remember { SendTimes.choices(ZonedDateTime.now()) }
            for (choice in choices) {
                val millis = choice.at.toInstant().toEpochMilli()
                TimeLine(if (choice.label == "Heute später") R.drawable.ic_snooze else if (choice.label == "Morgen früh") R.drawable.ic_sun else R.drawable.ic_calendar, choice.label, shortMoment(millis)) { leave { onTime(millis) } }
            }
            HorizontalDivider(Modifier.padding(horizontal = 20.dp, vertical = 4.dp), color = MaterialTheme.colorScheme.outlineVariant)
            TimeLine(R.drawable.ic_calendar, "Datum und Uhrzeit wählen", null) { picking = true }
        }
        if (picking) PickMoment(current, onClose = { picking = false }) { leave { onTime(it) } }
    }
}

const val LATER_OFFLINE = "Der Server übernimmt, sobald er wieder da ist. Bis dahin steht sie im Postausgang."

/** Was sich an dieser einen Mail einstellen lässt. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OptionsSheet(model: ComposeViewModel, onTemplate: () -> Unit, onSignature: () -> Unit, onDiscard: () -> Unit, onClose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Sheet(onClose) { leave ->
        Column(Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle("Optionen für diese Mail", null)
            Heading("Priorität")
            FlowRow(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((value, label) in PRIORITIES) Chip(label, model.priority == value) { model.choosePriority(value) }
            }
            Heading("Erinnern, wenn niemand antwortet")
            FlowRow(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Chip("Nein", model.followUpDays == null) { model.chooseFollowUp(null) }
                for (days in FOLLOW_UP_DAYS) Chip(if (days == 1) "1 Tag" else "$days Tage", model.followUpDays == days) { model.chooseFollowUp(days) }
            }
            Row(
                Modifier.padding(top = 8.dp).fillMaxWidth().toggleable(model.receipt, role = Role.Switch, onValueChange = model::chooseReceipt).heightIn(min = 56.dp).padding(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_receipt), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
                Text("Um eine Lesebestätigung bitten", Modifier.weight(1f).padding(vertical = 8.dp), style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
                Switch(model.receipt, onCheckedChange = null)
            }
            Line(R.drawable.ic_layout, "Vorlage einfügen") { leave(onTemplate) }
            Line(R.drawable.ic_signature, "Signatur", model.identity?.signatures?.firstOrNull { it.id == model.signatureId }?.name ?: if (model.signature == null) "Ohne" else null) { leave(onSignature) }
            HorizontalDivider(Modifier.padding(horizontal = 20.dp, vertical = 4.dp), color = colors.outlineVariant)
            Line(R.drawable.ic_trash, "Entwurf verwerfen", tint = colors.error) { leave(onDiscard) }
        }
    }
}

@Composable
private fun Heading(text: String) = Text(
    text, Modifier.padding(start = 20.dp, top = 12.dp, end = 20.dp, bottom = 4.dp).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

@Composable
fun Line(icon: Int, label: String, detail: String? = null, tint: Color = MaterialTheme.colorScheme.onSurface, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 56.dp).padding(horizontal = 20.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), contentDescription = null, Modifier.size(22.dp), tint = if (tint == colors.onSurface) colors.onSurfaceVariant else tint)
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, color = tint)
        if (detail != null) Text(detail, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
    }
}

/** Woran etwas angehängt werden kann. */
@Composable
fun AttachSheet(onFiles: () -> Unit, onPhotos: () -> Unit, onCamera: () -> Unit, onClose: () -> Unit) {
    Sheet(onClose) { leave ->
        Column(Modifier.navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle("Anhängen", null)
            Line(R.drawable.ic_file, "Dateien") { leave(onFiles) }
            Line(R.drawable.ic_image, "Fotos") { leave(onPhotos) }
            Line(R.drawable.ic_camera, "Kamera") { leave(onCamera) }
        }
    }
}

@Composable
fun TemplateSheet(app: HmeljApplication, templates: List<WireTemplate>, onChoose: (WireTemplate) -> Unit, onClose: () -> Unit) {
    val context = LocalContext.current
    Sheet(onClose) { leave ->
        Column(Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle(if (templates.isEmpty()) "Noch keine Vorlagen" else "Vorlage einfügen", if (templates.isEmpty()) "Vorlagen legst du im Browser an, danach stehen sie auch hier." else "Sie kommt an die Schreibmarke.")
            if (templates.isEmpty()) Line(R.drawable.ic_globe, "Im Browser anlegen") { leave { openServer(context, app, BrowserPage.TEMPLATES) } }
            for (template in templates) Line(R.drawable.ic_layout, template.name.ifBlank { "Ohne Namen" }) { leave { onChoose(template) } }
        }
    }
}

@Composable
fun SignatureSheet(signatures: List<WireSignature>, chosen: String?, onChoose: (WireSignature?) -> Unit, onClose: () -> Unit) {
    Sheet(onClose) { leave ->
        Column(Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle("Signatur", if (signatures.isEmpty()) "Für diesen Absender gibt es keine. Signaturen legst du im Browser an." else null)
            for (signature in signatures) Option(signature.name.ifBlank { "Ohne Namen" }, null, signature.id == chosen) { leave { onChoose(signature) } }
            Option("Ohne", null, chosen == null) { leave { onChoose(null) } }
        }
    }
}

@Composable
private fun Option(label: String, detail: String?, chosen: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().selectable(chosen, role = Role.RadioButton, onClick = onClick).heightIn(min = 56.dp).padding(horizontal = 20.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            if (!detail.isNullOrBlank()) Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        if (chosen) Icon(painterResource(R.drawable.ic_check), contentDescription = null, Modifier.size(22.dp), tint = colors.onPrimaryContainer)
    }
}

/** Von welcher Adresse. Wer eine ganze Domain hat, darf den Teil vor dem @ frei wählen. */
@Composable
fun SenderSheet(model: ComposeViewModel, onClose: () -> Unit) {
    var other by rememberSaveable { mutableStateOf<String?>(null) }
    val free = other?.let { id -> model.identities.firstOrNull { it.id == id } }
    if (free != null) return OtherAddress(free, model, onClose)
    Sheet(onClose) { leave ->
        Column(Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp)) {
            SheetTitle("Senden als", null)
            for (identity in model.identities) {
                val own = identity.id == model.identity?.id
                Option(identity.name.ifBlank { identity.email }, identity.email, own && model.fromAddress == null) { leave { model.chooseSender(identity, null) } }
                if (own && model.fromAddress != null) Option(identity.name.ifBlank { identity.email }, model.fromAddress, true) { leave { } }
                model.catchAll(identity)?.let { domain -> Line(R.drawable.ic_compose, "Andere Adresse bei $domain") { other = identity.id } }
            }
        }
    }
}

@Composable
private fun OtherAddress(identity: WireIdentity, model: ComposeViewModel, onClose: () -> Unit) {
    val domain = Identities.domainOf(identity).orEmpty()
    var local by rememberSaveable { mutableStateOf(model.fromAddress?.takeIf { model.identity?.id == identity.id }?.substringBeforeLast('@').orEmpty()) }
    val valid = Identities.validLocal(local.trim())
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Andere Adresse", style = MaterialTheme.typography.titleLarge) },
        text = {
            OutlinedTextField(
                local, { local = it.substringBefore('@') }, Modifier.fillMaxWidth().imePadding(), label = { Text("Vor dem @") }, suffix = { Text("@$domain") }, singleLine = true,
                isError = local.isNotEmpty() && !valid, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
            )
        },
        confirmButton = { DialogButton("Übernehmen", enabled = valid) { model.chooseSender(identity, "${local.trim()}@$domain"); onClose() } },
        dismissButton = { DialogButton("Abbrechen", onClick = onClose) },
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
    )
}

/** [current] null: Es gibt an der Schreibmarke noch keinen Link. */
@Composable
fun LinkDialog(current: String?, onLink: (String?) -> Unit, onClose: () -> Unit) {
    var address by rememberSaveable { mutableStateOf(current.orEmpty()) }
    val target = linkOf(address)
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Link", style = MaterialTheme.typography.titleLarge) },
        text = {
            OutlinedTextField(
                address, { address = it }, Modifier.fillMaxWidth(), label = { Text("Adresse") }, singleLine = true, isError = address.isNotBlank() && target == null,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            )
        },
        confirmButton = { DialogButton("Übernehmen", enabled = target != null) { onLink(target); onClose() } },
        dismissButton = {
            if (current != null) DialogButton("Entfernen") { onLink(null); onClose() } else DialogButton("Abbrechen", onClick = onClose)
        },
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
    )
}

/** Aus „beispiel.de“ wird eine Webadresse, aus „nora@post.example“ eine Mailadresse. Anderes als Web und Mail nimmt die App nicht. */
fun linkOf(typed: String): String? {
    val text = typed.trim()
    return when {
        text.isEmpty() || text.any { it.isWhitespace() } -> null
        Regex("^(?:https?://|mailto:).+", RegexOption.IGNORE_CASE).matches(text) -> text
        com.hmelj.app.data.compose.Recipients.isAddress(text) -> "mailto:$text"
        ':' in text.substringBefore('/').substringBefore('.') -> null
        '.' in text.trim('.') -> "https://$text"
        else -> null
    }
}

val PRIORITIES = listOf("low" to "Niedrig", "normal" to "Normal", "high" to "Hoch")
val FOLLOW_UP_DAYS = listOf(1, 2, 3, 5, 7)
