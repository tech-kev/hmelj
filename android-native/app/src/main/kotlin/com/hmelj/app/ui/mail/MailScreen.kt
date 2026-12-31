package com.hmelj.app.ui.mail

import androidx.compose.foundation.layout.height
import androidx.compose.runtime.LaunchedEffect
import com.hmelj.app.HmeljApplication
import com.hmelj.app.sync.LoadOutcome
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import java.io.File
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.text.format.Formatter
import android.webkit.WebView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import com.hmelj.app.ui.components.HmeljSnackbar
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.hmelj.app.R
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.db.MailEntity
import com.hmelj.app.data.mail.ImagePermission
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.components.PersonAvatar
import com.hmelj.app.ui.list.MailDates
import com.hmelj.app.ui.theme.HmeljTheme
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.launch

@Composable
fun MailScreen(mailId: Long, app: HmeljApplication, onBack: () -> Unit) {
    val mails = app.mails
    val colors = MaterialTheme.colorScheme
    val mail by remember(mailId) { mails.mail(mailId) }.collectAsNullable()
    val body by remember(mailId) { mails.body(mailId) }.collectAsNullable()
    val attachments by remember(mailId) { mails.attachments(mailId) }.collectAsNullable()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val notYet: (String) -> Unit = { what ->
        scope.launch {
            snackbar.currentSnackbarData?.dismiss()
            snackbar.showSnackbar("$what kommt in einer späteren Etappe")
        }
    }

    // Fehlt der Text, kommt er vor allen anderen dran, und sobald der Server wieder antwortet.
    val missing = body != null && body?.value == null
    LaunchedEffect(mailId, missing) {
        while (missing) {
            app.content.loadNow(mailId)
            delay(RETRY_MS)
        }
    }
    val openFile: (AttachmentEntity) -> Unit = { file ->
        if (file.storedPath != null) notYet("Anhang öffnen")
        else scope.launch {
            if (app.content.loadAttachment(file.mailId, file.position) != LoadOutcome.DONE) {
                snackbar.currentSnackbarData?.dismiss()
                snackbar.showSnackbar("Der Anhang ist nicht auf dem Handy und der Server antwortet nicht.")
            }
        }
    }

    Column(Modifier.fillMaxSize().background(colors.surfaceContainerLow).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        Row(
            Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top)).padding(horizontal = 6.dp).heightIn(min = 60.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconAction(R.drawable.ic_arrow_left, "Zurück", onBack)
            Spacer(Modifier.weight(1f))
            val flagged = mail?.value?.flagged == true
            IconAction(
                if (flagged) R.drawable.ic_star_filled else R.drawable.ic_star, if (flagged) "Markierung entfernen" else "Markieren",
                { notYet("Markieren") }, tint = if (flagged) HmeljTheme.colors.star else colors.onSurface,
            )
            IconAction(R.drawable.ic_more, "Mehr", { notYet("Mehr") }, iconModifier = Modifier.rotate(90f))
        }
        Box(Modifier.weight(1f)) {
            mail?.value?.let { MailContent(it, body, attachments?.value.orEmpty(), onFile = openFile, inlineImage = { id -> inlineImage(app, mailId, id) }, onNotYet = notYet) }
            HmeljSnackbar(snackbar, Modifier.align(Alignment.BottomCenter))
        }
        HorizontalDivider(color = colors.outlineVariant)
        Row(
            Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).padding(start = 16.dp, top = 10.dp, end = 10.dp, bottom = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                Modifier.weight(1f).heightIn(min = 52.dp).clip(MaterialTheme.shapes.medium).background(colors.primary)
                    .clickable(role = Role.Button) { notYet("Antworten") },
                horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally), verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_reply), contentDescription = null, Modifier.size(20.dp), tint = colors.onPrimary)
                Text("Antworten", style = MaterialTheme.typography.labelLarge, color = colors.onPrimary)
            }
            IconAction(R.drawable.ic_archive, "Archivieren", { notYet("Archivieren") })
            IconAction(R.drawable.ic_snooze, "Zurückstellen", { notYet("Zurückstellen") })
            IconAction(R.drawable.ic_trash, "Löschen", { notYet("Löschen") })
        }
    }
}

/** Unterscheidet „noch nicht gelesen“ von „gelesen und leer“. */
private class Loaded<T>(val value: T)

@Composable
private fun <T> kotlinx.coroutines.flow.Flow<T>.collectAsNullable() =
    produceState<Loaded<T>?>(null, this) { collect { value = Loaded(it) } }

/** Fragt die Webansicht auf ihrem eigenen Thread, deshalb darf es dauern. */
private fun inlineImage(app: HmeljApplication, mailId: Long, contentId: String): InlineImage? {
    val image = runBlocking { app.content.inlineImage(mailId, contentId) } ?: return null
    val file = File(image.storedPath ?: return null)
    return if (file.exists()) InlineImage(image.mimeType, file::inputStream) else null
}

@Composable
private fun MailContent(
    mail: MailEntity, body: Loaded<String?>?, attachments: List<AttachmentEntity>, onFile: (AttachmentEntity) -> Unit, inlineImage: (String) -> InlineImage?,
    onNotYet: (String) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    var showImages by rememberSaveable { mutableStateOf(false) }
    val html = body?.value
    val hasRemoteImages = remember(html) { html != null && MailDocument.REMOTE in html }
    val dates = remember { MailDates(LocalDate.now(), ZoneId.systemDefault()) }
    val sender = mail.fromName.ifBlank { mail.fromAddress }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = 20.dp, top = 4.dp, end = 20.dp, bottom = 20.dp)) {
        Text(
            mail.subject.ifBlank { "Kein Betreff" }, Modifier.padding(bottom = 16.dp).semantics { heading() },
            style = MaterialTheme.typography.headlineSmall, color = colors.onSurface,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            PersonAvatar(mail.fromName, mail.fromAddress)
            Column(Modifier.weight(1f)) {
                Text(sender, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text("an mich · ${dates.time(mail.date)}", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            }
            IconAction(R.drawable.ic_chevron_down, "Empfänger und Prüfung zeigen", { onNotYet("Empfänger und Prüfung") })
        }
        if (attachments.isNotEmpty()) Attachments(attachments, onFile)
        if (hasRemoteImages && !showImages) {
            Row(
                Modifier.padding(top = 14.dp).fillMaxWidth().heightIn(min = 48.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.small)
                    .padding(start = 14.dp, end = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ic_image), contentDescription = null, Modifier.size(19.dp), tint = colors.onSurfaceVariant)
                Text("Bilder nicht geladen", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = colors.onSurface)
                TextButton(onClick = { showImages = true }) { Text("Anzeigen", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) }
            }
        }
        Box(Modifier.padding(top = 18.dp)) {
            when {
                body == null -> Unit
                html == null -> MissingBody()
                else -> MailBody(html, if (showImages) ImagePermission.ALL else ImagePermission.NONE, inlineImage = inlineImage)
            }
        }
    }
}

/** Der Text der Mail in der abgeschotteten Webansicht. */
@Composable
fun MailBody(html: String, images: ImagePermission, inlineImage: (String) -> InlineImage? = { null }) {
    val remote = (LocalContext.current.applicationContext as HmeljApplication).remoteImages
    val colors = MaterialTheme.colorScheme
    val style = remember(colors) { MailStyle(colors.onSurface.css(), colors.onSurfaceVariant.css(), colors.primary.css(), colors.outlineVariant.css()) }
    var generation by remember { mutableIntStateOf(0) }
    key(generation) {
        AndroidView(
            // Die Webansicht malt den Hintergrund einer Mail sonst über Betreff und Rand hinaus.
            modifier = Modifier.fillMaxWidth().clipToBounds(),
            factory = { context -> MailWebView(context, { openLink(context, it) }, inlineImage, remote::open, onGone = { generation++ }) },
            update = { view ->
                val wanted = Triple(html, style, images)
                if (view.tag != wanted) {
                    view.tag = wanted
                    view.show(html, style, images)
                }
            },
            onRelease = WebView::destroy,
        )
    }
}

private fun Color.css() = "#%06X".format(toArgb() and 0xFFFFFF)

private fun openLink(context: Context, url: Uri) {
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        // Keine App für diese Art von Link: Es passiert nichts, statt dass hmelj abstürzt.
    }
}

@Composable
private fun MissingBody() {
    val colors = MaterialTheme.colorScheme
    var late by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(HINT_AFTER_MS)
        late = true
    }
    if (!late) {
        return Column(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            for (width in listOf(1f, .92f, .6f)) {
                Box(Modifier.fillMaxWidth(width).height(14.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.extraSmall))
            }
        }
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 56.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(painterResource(R.drawable.ic_wifi_off), contentDescription = null, Modifier.size(40.dp), tint = colors.onSurfaceVariant)
        Text("Der Text ist noch nicht auf dem Handy", Modifier.padding(top = 16.dp), style = MaterialTheme.typography.titleLarge, color = colors.onSurface)
        Text(
            "Er lädt, sobald der Server wieder da ist. Archivieren und Verschieben geht trotzdem.", Modifier.padding(top = 6.dp),
            style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant,
        )
    }
}

@Composable
private fun Attachments(attachments: List<AttachmentEntity>, onFile: (AttachmentEntity) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    Row(Modifier.padding(top = 14.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (file in attachments) {
            Row(
                Modifier.widthIn(max = 270.dp).heightIn(min = 56.dp).clip(MaterialTheme.shapes.small).border(1.dp, colors.outlineVariant, MaterialTheme.shapes.small)
                    .clickable(role = Role.Button) { onFile(file) }.padding(start = 8.dp, top = 6.dp, end = 14.dp, bottom = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.size(38.dp, 42.dp).background(colors.errorContainer, MaterialTheme.shapes.extraSmall), contentAlignment = Alignment.Center) {
                    Text(File(file.name).extension.take(4).uppercase(), style = HmeljTheme.badge, color = colors.error, maxLines = 1)
                }
                Column {
                    Text(file.name, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            painterResource(if (file.storedPath != null) R.drawable.ic_check else R.drawable.ic_download),
                            contentDescription = if (file.storedPath != null) "gespeichert" else "noch nicht geladen",
                            Modifier.size(13.dp), tint = colors.onSurfaceVariant,
                        )
                        Text(Formatter.formatShortFileSize(context, file.size), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Normal, color = colors.onSurfaceVariant)
                    }
                }
            }
        }
    }
}

private const val RETRY_MS = 5_000L
private const val HINT_AFTER_MS = 10_000L
