package com.hmelj.app.ui.compose

import android.content.ActivityNotFoundException
import android.util.TypedValue
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import androidx.core.content.res.ResourcesCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.compose.SendQuestion
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftMode
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.TextAction
import com.hmelj.app.ui.editor.Block
import com.hmelj.app.ui.editor.BlockMark
import com.hmelj.app.ui.editor.Inline
import com.hmelj.app.ui.editor.RichEditText
import com.hmelj.app.ui.editor.RichText
import com.hmelj.app.ui.mail.InlineImage
import com.hmelj.app.ui.mail.inlineImage
import com.hmelj.app.ui.sort.MessageBar
import java.io.File
import kotlinx.coroutines.launch

/** Der Moment des Sendens, solange noch etwas zu fragen ist. */
private class Pending(val at: Long?, val questions: List<SendQuestion>)

/** Eine Mail schreiben. [onDone] genau einmal: gesendet, geschlossen oder verworfen. */
@Composable
fun ComposeScreen(draftId: Long, model: ComposeViewModel, app: HmeljApplication, onDone: () -> Unit) {
    LaunchedEffect(draftId) { model.open(draftId) }
    val done by rememberUpdatedState(onDone)
    LaunchedEffect(model.gone) { if (model.gone) done() }
    val activity = LocalActivity.current
    val lifecycle = LocalLifecycleOwner.current
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            // Beim Drehen geht es gleich weiter, dabei ist nichts zum Server zu bringen.
            if (event == Lifecycle.Event.ON_STOP && activity?.isChangingConfigurations != true) model.pause()
            if (event == Lifecycle.Event.ON_START) model.resume()
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose { lifecycle.lifecycle.removeObserver(observer) }
    }
    val close = {
        if (model.notSaved) {
            app.messages.say("Schaffe erst Platz auf dem Handy, sonst fehlen die letzten Änderungen")
        } else {
            model.close()
            done()
        }
    }
    // Sonst braucht „Zurück“ nichts Eigenes: Verschwindet die Seite, schließt das Modell den Entwurf.
    BackHandler(enabled = model.notSaved, onBack = close)
    val colors = MaterialTheme.colorScheme
    Box(Modifier.fillMaxSize().background(colors.surfaceContainerLow)) {
        model.loaded?.let { Editor(it, model, app, onClose = close, onDone = { done() }) }
    }
}

@Composable
private fun Editor(draft: DraftEntity, model: ComposeViewModel, app: HmeljApplication, onClose: () -> Unit, onDone: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val files by model.attachments.collectAsStateWithLifecycle()
    val offline by app.link.offlineSince.collectAsStateWithLifecycle()
    var editor by remember { mutableStateOf<RichEditText?>(null) }
    var active by remember { mutableStateOf(RichEditText.Active(emptySet(), null, Block.TEXT)) }
    var allFields by rememberSaveable { mutableStateOf(draft.recipientsCc.isNotEmpty() || draft.recipientsBcc.isNotEmpty()) }
    var options by rememberSaveable { mutableStateOf(false) }
    var later by rememberSaveable { mutableStateOf(false) }
    var senders by rememberSaveable { mutableStateOf(false) }
    var attach by rememberSaveable { mutableStateOf(false) }
    var templates by rememberSaveable { mutableStateOf(false) }
    var signatures by rememberSaveable { mutableStateOf(false) }
    var linking by rememberSaveable { mutableStateOf(false) }
    var pending by remember { mutableStateOf<Pending?>(null) }
    var sending by remember { mutableStateOf(false) }
    val say: (String) -> Unit = { app.messages.say(it) }

    // Ein Kalender, eine Galerie oder die Kamera verdrängt die App oft aus dem Speicher. Der Weg des Fotos überlebt das.
    var photo by rememberSaveable { mutableStateOf<String?>(null) }
    val pickFiles = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { model.attach(it) }
    val pickPhotos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { model.attach(it) }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken ->
        val file = photo?.let(::File) ?: return@rememberLauncherForActivityResult
        photo = null
        if (taken && file.length() > 0) model.attachPhoto(file) else file.delete()
    }
    fun launch(start: () -> Unit) = try {
        start()
    } catch (_: ActivityNotFoundException) {
        say("Auf dem Handy gibt es keine App dafür")
    }

    fun finish(at: Long?) {
        if (sending) return
        sending = true
        scope.launch { if (model.send(at)) onDone() else sending = false }
    }

    fun trySend(at: Long?) {
        if (sending) return
        model.obstacle()?.let { return say(it) }
        scope.launch {
            val questions = model.questions()
            if (questions.isEmpty()) finish(at) else pending = Pending(at, questions)
        }
    }

    val picture: (String) -> InlineImage? = { id ->
        val file = files.firstOrNull { it.contentId == id }
        val stored = file?.storedPath?.let(::File)?.takeIf { it.exists() }
        if (stored != null) InlineImage(file.mimeType, stored::inputStream) else (file?.sourceMailId ?: draft.sourceMailId)?.let { inlineImage(app, it, id) }
    }

    Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.union(WindowInsets.ime))) {
        Row(Modifier.heightIn(min = 60.dp).padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconAction(R.drawable.ic_close, "Schließen, der Entwurf bleibt", onClose)
            Text(titleOf(draft.mode), Modifier.weight(1f).padding(horizontal = 6.dp).semantics { heading() }, style = MaterialTheme.typography.titleLarge, color = colors.onSurface)
            IconAction(R.drawable.ic_more, "Optionen für diese Mail", { options = true }, iconModifier = Modifier.rotate(90f))
        }
        if (model.notSaved) Banner("Das Handy ist voll. Die letzten Änderungen sind noch nicht gesichert. Schaffe Platz und lass die App so lange offen.")
        Box(Modifier.weight(1f)) {
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                val toFocus = remember { FocusRequester() }
                if (model.identities.size > 1 || model.identity?.let(model::catchAll) != null) Sender(model) { senders = true }
                RecipientRow("An", model.to, model, toFocus) { if (!allFields) TextAction("Cc, Bcc", { allFields = true }, Modifier.padding(horizontal = 12.dp)) }
                if (allFields) {
                    RecipientRow("Cc", model.cc, model)
                    RecipientRow("Bcc", model.bcc, model)
                }
                Subject(model)
                DeviationChips(model)
                AttachmentRow(files.filter { it.contentId == null }, model.attaching, model::detach)
                val quote: @Composable () -> Unit = { model.quote?.let { FixedBlock("Zitat", it, picture, model::removeQuote) } }
                if (model.quoteAbove) quote()
                Body(model, { editor = it }) { active = it }
                model.signature?.let { FixedBlock("Signatur", it, picture) { model.chooseSignature(null) } }
                if (!model.quoteAbove) quote()
                Spacer(Modifier.size(24.dp))
                FirstFocus(draft, toFocus, editor)
            }
            MessageBar(app.messages, Modifier.align(Alignment.BottomCenter))
        }
        HorizontalDivider(color = colors.outlineVariant)
        Toolbar(
            active, onToggle = { editor?.toggle(it) }, onBlock = { editor?.toggle(it) }, onLink = { linking = true }, onAttach = { attach = true }, onTemplate = { templates = true },
            onLater = { if (model.obstacle()?.let(say) == null) later = true }, onSend = { trySend(null) },
        )
    }

    if (options) OptionsSheet(model, onTemplate = { templates = true }, onSignature = { signatures = true }, onDiscard = { model.close(discard = true); onDone() }) { options = false }
    if (later) LaterSheet("Später senden", if (offline != null) LATER_OFFLINE else null, { later = false }) { trySend(it) }
    if (senders) SenderSheet(model) { senders = false }
    if (signatures) SignatureSheet(model.identity?.signatures.orEmpty(), model.signatureId, model::chooseSignature) { signatures = false }
    if (templates) TemplateSheet(app, model.templates, { chosen -> scope.launch { model.template(chosen).let { editor?.paste(it) } } }) { templates = false }
    if (linking) LinkDialog(active.link, { editor?.setLink(it) }) { linking = false }
    if (attach) AttachSheet(
        onFiles = { launch { pickFiles.launch(arrayOf("*/*")) } },
        onPhotos = { launch { pickPhotos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) } },
        onCamera = {
            val target = app.draftFiles.photoTarget()
            photo = target.path
            launch { camera.launch(FileProvider.getUriForFile(app, "${app.packageName}.dateien", target)) }
        },
    ) { attach = false }
    pending?.let {
        Confirm(
            it, model.missing?.names.orEmpty(), onSend = { scope.launch { model.dropMissing(without = true); finish(it.at) } },
            onAttach = { attach = true; scope.launch { model.dropMissing(without = false) } },
        ) { pending = null }
    }
}

@Composable
private fun Confirm(pending: Pending, missing: List<String>, onSend: () -> Unit, onAttach: () -> Unit, onClose: () -> Unit) {
    val noFile = SendQuestion.NO_ATTACHMENT in pending.questions
    val noSubject = SendQuestion.NO_SUBJECT in pending.questions
    if (SendQuestion.FILE_MISSING in pending.questions) return Ask(
        "Ein Anhang fehlt",
        listOfNotNull(
            if (missing.isEmpty()) "An dieser Mail hing mehr, als jetzt noch auf dem Handy liegt." else "Nicht mehr auf dem Handy: ${missing.joinToString(", ")}.",
            "Der Betreff fehlt auch.".takeIf { noSubject },
        ).joinToString(" "),
        listOf("Neu anhängen" to onAttach, (if (pending.at == null) "So senden" else "So planen") to onSend), onClose,
    )
    Ask(
        if (noFile) "Anhang vergessen?" else "Ohne Betreff senden?",
        listOfNotNull("Im Text geht es um einen Anhang, es hängt aber keiner an.".takeIf { noFile }, "Der Betreff fehlt auch.".takeIf { noFile && noSubject }).joinToString(" ").ifEmpty { null },
        listOfNotNull(("Anhängen" to onAttach).takeIf { noFile }, (if (pending.at == null) "Trotzdem senden" else "Trotzdem planen") to onSend), onClose,
    )
}

fun titleOf(mode: String) = when (mode) {
    DraftMode.REPLY -> "Antworten"
    DraftMode.REPLY_ALL -> "Allen antworten"
    DraftMode.FORWARD -> "Weiterleiten"
    else -> "Neue Mail"
}

/** Beim ersten Öffnen steht die Schreibmarke dort, wo etwas fehlt. Nach dem Drehen bleibt sie, wo sie war. */
@Composable
private fun FirstFocus(draft: DraftEntity, to: FocusRequester, editor: RichEditText?) {
    var placed by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(editor) {
        if (placed || editor == null) return@LaunchedEffect
        placed = true
        if (draft.recipientsTo.isBlank()) to.requestFocus() else editor.requestFocus()
    }
}

@Composable
private fun Sender(model: ComposeViewModel, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val identity = model.identity
    val address = model.fromAddress ?: identity?.email.orEmpty()
    FieldRow(
        "Von", Modifier.clickable(role = Role.DropdownList, onClickLabel = "Absender wählen", onClick = onClick),
        end = { Icon(painterResource(R.drawable.ic_chevron_down), contentDescription = null, Modifier.padding(end = 12.dp).size(20.dp), tint = colors.onSurfaceVariant) },
    ) { modifier ->
        Column(modifier.padding(vertical = 6.dp).semantics(mergeDescendants = true) { }) {
            Text(identity?.name?.ifBlank { null } ?: address.ifBlank { "Absender wählen" }, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (!identity?.name.isNullOrBlank()) Text(address, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
        }
    }
}

@Composable
private fun Subject(model: ComposeViewModel) {
    val colors = MaterialTheme.colorScheme
    FieldRow("Betreff") { modifier ->
        BasicTextField(
            model.subjectInput, modifier.heightIn(min = 48.dp).semantics { contentDescription = "Betreff" },
            inputTransformation = model.enteringSubject, textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface, fontWeight = FontWeight.SemiBold), cursorBrush = SolidColor(colors.primary),
            keyboardOptions = KeyboardOptions(KeyboardCapitalization.Sentences, imeAction = ImeAction.Next),
            decorator = { inner -> Box(Modifier.padding(vertical = 6.dp), contentAlignment = Alignment.CenterStart) { inner() } },
        )
    }
}

@Composable
private fun Body(model: ComposeViewModel, onEditor: (RichEditText?) -> Unit, onActive: (RichEditText.Active) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val density = LocalResources.current.displayMetrics.density
    val scale = LocalDensity.current.fontScale
    val start by produceState<RichText?>(null) { value = model.text() }
    val text = start ?: return Box(Modifier.fillMaxWidth().heightIn(min = 160.dp))
    AndroidView(
        modifier = Modifier.fillMaxWidth().heightIn(min = 160.dp).padding(horizontal = 20.dp, vertical = 14.dp),
        factory = { context ->
            RichEditText(context, BlockMark.Look(colors.primary.toArgb(), colors.onSurfaceVariant.toArgb(), colors.outlineVariant.toArgb(), density)).apply {
                typeface = ResourcesCompat.getFont(context, R.font.instrument_sans)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                setLineSpacing(0f, 1.2f)
                setTextColor(colors.onSurface.toArgb())
                setHintTextColor(colors.onSurfaceVariant.toArgb())
                // Ohne das nimmt Android seine eigene Akzentfarbe statt unserer.
                highlightColor = colors.primary.copy(alpha = .3f).toArgb()
                textCursorDrawable?.mutate()?.let { it.setTint(colors.primary.toArgb()); textCursorDrawable = it }
                textSelectHandle?.mutate()?.let { it.setTint(colors.primary.toArgb()); setTextSelectHandle(it) }
                textSelectHandleLeft?.mutate()?.let { it.setTint(colors.primary.toArgb()); setTextSelectHandleLeft(it) }
                textSelectHandleRight?.mutate()?.let { it.setTint(colors.primary.toArgb()); setTextSelectHandleRight(it) }
                hint = "Text schreiben"
                minimumHeight = (132 * density * scale).toInt()
                gravity = android.view.Gravity.TOP or android.view.Gravity.START
                contentDescription = "Text der Mail"
                content = text
                model.caret?.let { setSelection(it.coerceIn(0, length())) }
                onContentChange = model::textChanged
                onActiveChange = onActive
                model.bind { content }
                onEditor(this)
            }
        },
        onRelease = {
            model.caret = it.selectionStart
            model.unbind()
            onEditor(null)
        },
    )
}

@Composable
private fun Toolbar(
    active: RichEditText.Active, onToggle: (Inline) -> Unit, onBlock: (Block) -> Unit, onLink: () -> Unit, onAttach: () -> Unit, onTemplate: () -> Unit, onLater: () -> Unit, onSend: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    var formatting by rememberSaveable { mutableStateOf(false) }
    val scale = LocalDensity.current.fontScale
    BoxWithConstraints {
        // Bei großer Schrift oder wenig Breite fällt das Wort weg, nicht der Knopf.
        val word = maxWidth > 300.dp + 60.dp * scale
        Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            if (formatting) {
                Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                    Letter("F", "Fett", Inline.BOLD in active.styles, FontWeight.Bold) { onToggle(Inline.BOLD) }
                    Letter("K", "Kursiv", Inline.ITALIC in active.styles, italic = true) { onToggle(Inline.ITALIC) }
                    Letter("U", "Unterstrichen", Inline.UNDERLINE in active.styles, line = true) { onToggle(Inline.UNDERLINE) }
                    Tool(R.drawable.ic_list_bullet, "Liste", active.block == Block.BULLET) { onBlock(Block.BULLET) }
                    Tool(R.drawable.ic_list_numbered, "Nummerierung", active.block == Block.NUMBER) { onBlock(Block.NUMBER) }
                    Tool(R.drawable.ic_link, "Link", active.link != null, onLink)
                    Tool(R.drawable.ic_quote, "Zitat", active.block == Block.QUOTE) { onBlock(Block.QUOTE) }
                }
                IconAction(R.drawable.ic_close, "Formatieren beenden", { formatting = false })
            } else {
                IconAction(R.drawable.ic_format, "Formatieren", { formatting = true })
                IconAction(R.drawable.ic_attachment, "Anhängen", onAttach)
                IconAction(R.drawable.ic_layout, "Vorlage einfügen", onTemplate)
                Spacer(Modifier.weight(1f))
                IconAction(R.drawable.ic_snooze, "Später senden", onLater)
                Button(
                    onSend, Modifier.padding(start = 8.dp, end = 8.dp).heightIn(min = 48.dp), shape = MaterialTheme.shapes.medium,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primary, contentColor = colors.onPrimary),
                ) {
                    Icon(painterResource(R.drawable.ic_send), contentDescription = if (word) null else "Senden", Modifier.size(20.dp), tint = colors.onPrimary)
                    if (word) Text("Senden", Modifier.padding(start = 10.dp), style = MaterialTheme.typography.labelLarge, color = colors.onPrimary, maxLines = 1)
                }
            }
        }
    }
}

@Composable
private fun Tool(icon: Int, label: String, on: Boolean, onClick: () -> Unit) =
    IconAction(icon, label, onClick, Modifier.semantics { toggled(on) }, active = on)

private fun androidx.compose.ui.semantics.SemanticsPropertyReceiver.toggled(on: Boolean) {
    this[androidx.compose.ui.semantics.SemanticsProperties.ToggleableState] = if (on) androidx.compose.ui.state.ToggleableState.On else androidx.compose.ui.state.ToggleableState.Off
}

/** Für Fett, Kursiv und Unterstrichen hat die Weboberfläche keine Zeichen, dort stehen auch Buchstaben. */
@Composable
private fun Letter(letter: String, label: String, on: Boolean, weight: FontWeight = FontWeight.Normal, italic: Boolean = false, line: Boolean = false, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Box(
        Modifier.size(48.dp).clip(MaterialTheme.shapes.small).background(if (on) colors.primaryContainer else colors.surfaceContainerLow).clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = label; toggled(on) },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            letter, style = MaterialTheme.typography.titleLarge, fontWeight = weight, fontStyle = if (italic) FontStyle.Italic else null,
            textDecoration = if (line) TextDecoration.Underline else null, color = if (on) colors.onPrimaryContainer else colors.onSurface,
        )
    }
}
