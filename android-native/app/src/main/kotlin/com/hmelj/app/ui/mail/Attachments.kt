package com.hmelj.app.ui.mail

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.db.AttachmentEntity
import com.hmelj.app.data.storage.SafeFileName
import com.hmelj.app.data.storage.SharedFiles
import com.hmelj.app.sync.LoadOutcome
import com.hmelj.app.ui.settings.bytes
import com.hmelj.app.ui.theme.HmeljTheme
import com.hmelj.app.ui.theme.limited
import com.hmelj.app.ui.theme.tabular
import java.io.File
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Zeigt eine Leiste, auf Wunsch mit einem Knopf. */
fun interface Say {
    operator fun invoke(text: String, action: String?, onAction: () -> Unit)

    operator fun invoke(text: String) = invoke(text, null) {}
}

private enum class FileAction { OPEN, SHARE, SAVE }

/** Seitlich rollende Reihe. Antippen lädt und öffnet, lange drücken bietet Teilen und Speichern an. */
@Composable
fun Attachments(app: HmeljApplication, attachments: List<AttachmentEntity>, say: Say, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val progress by app.content.progress.collectAsStateWithLifecycle()
    // Welche Datei gerade einen Ort sucht. Android kann die App währenddessen beenden.
    var saving by rememberSaveable { mutableStateOf<String?>(null) }
    val place = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val target = result.data?.data?.takeIf { result.resultCode == Activity.RESULT_OK }
        val (mailId, position) = saving?.split(':') ?: return@rememberLauncherForActivityResult
        saving = null
        if (target != null) {
            app.scope.launch {
                val saved = save(app, mailId.toLong(), position.toInt(), target)
                withContext(Dispatchers.Main) { say(if (saved) "Gespeichert" else "Speichern hat nicht geklappt") }
            }
        }
    }

    // Was der Nutzer gerade holt, und was dabei nicht gekommen ist. Die Leiste allein ist nach Sekunden weg.
    val running = remember { mutableStateMapOf<Int, Job>() }
    val failed = remember { mutableStateMapOf<Int, LoadOutcome>() }

    fun run(file: AttachmentEntity, action: FileAction) {
        if (running[file.position]?.isActive == true) return
        failed -= file.position
        running[file.position] = scope.launch {
            val outcome = try {
                ensure(app, file)
            } finally {
                running -= file.position
            }
            if (outcome != LoadOutcome.DONE) {
                failed[file.position] = outcome
                return@launch say(explain(outcome), "Erneut versuchen") { run(file, action) }
            }
            val ready = app.database.mails().attachment(file.mailId, file.position) ?: return@launch
            try {
                when (action) {
                    FileAction.OPEN -> context.startActivity(viewer(app, ready))
                    FileAction.SHARE -> context.startActivity(Intent.createChooser(sender(app, ready), null))
                    FileAction.SAVE -> {
                        saving = "${file.mailId}:${file.position}"
                        place.launch(
                            Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(SharedFiles.typeOf(ready))
                                .putExtra(Intent.EXTRA_TITLE, SafeFileName.of(ready.name)),
                        )
                    }
                }
            } catch (_: ActivityNotFoundException) {
                if (action == FileAction.OPEN) say("Keine App auf dem Handy öffnet diese Datei", "Speichern") { run(file, FileAction.SAVE) }
                else say("Das kann dieses Handy nicht")
            } catch (_: IOException) {
                say("Das Handy ist fast voll")
            } catch (_: SecurityException) {
                say("Keine App auf dem Handy öffnet diese Datei", "Speichern") { run(file, FileAction.SAVE) }
            }
        }
    }

    Row(modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (file in attachments) {
            val job = running[file.position]
            AttachmentTile(
                file, progress[file.mailId to file.position] ?: 0f.takeIf { job != null && file.storedPath == null }, failed = file.position in failed, onCancel = job?.let { { it.cancel() } },
                onOpen = { run(file, FileAction.OPEN) }, onShare = { run(file, FileAction.SHARE) }, onSave = { run(file, FileAction.SAVE) },
            )
        }
    }
}

@Composable
private fun AttachmentTile(
    file: AttachmentEntity, progress: Float?, failed: Boolean,
    /** Bricht ab, was der Nutzer selbst angestoßen hat. */
    onCancel: (() -> Unit)?,
    onOpen: () -> Unit, onShare: () -> Unit, onSave: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    val stored = file.storedPath != null
    val cancel = onCancel.takeIf { progress != null }
    // So, wie die Datei auch beim Speichern heißt. Der Absender könnte sonst einen Pfad vortäuschen.
    val name = SafeFileName.of(file.name)
    Box {
        Row(
            Modifier.widthIn(max = 270.dp).heightIn(min = 56.dp).clip(MaterialTheme.shapes.small).border(1.dp, colors.outlineVariant, MaterialTheme.shapes.small)
                .combinedClickable(
                    role = Role.Button, onClickLabel = if (cancel != null) "Abbrechen" else if (stored) "Öffnen" else "Laden und öffnen", onLongClickLabel = "Öffnen, teilen oder speichern",
                    onLongClick = { menu = true }, onClick = cancel ?: onOpen,
                ).padding(start = 8.dp, top = 6.dp, end = 14.dp, bottom = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(38.dp, 42.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.extraSmall), contentAlignment = Alignment.Center) {
                val extension = File(name).extension.take(4).uppercase()
                if (extension.isEmpty()) Icon(painterResource(R.drawable.ic_file), contentDescription = null, Modifier.size(20.dp), tint = colors.onSurfaceVariant)
                else Text(extension, style = HmeljTheme.badge.limited(1f), color = colors.onSurfaceVariant, maxLines = 1)
            }
            Column {
                Text(name, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, color = colors.onSurface, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (progress != null) CircularProgressIndicator({ progress }, Modifier.size(13.dp), color = colors.primary, strokeWidth = 2.dp, trackColor = colors.surfaceContainerHighest)
                    else Icon(
                        painterResource(if (stored) R.drawable.ic_check else if (failed) R.drawable.ic_alert else R.drawable.ic_download),
                        contentDescription = if (stored) "auf dem Handy" else if (failed) null else "noch nicht geladen", Modifier.size(13.dp), tint = if (failed && !stored) colors.error else colors.onSurfaceVariant,
                    )
                    Text(
                        when {
                            progress != null -> "${(progress * 100).toInt()} % von ${bytes(file.size)}"
                            failed && !stored -> "Nicht geladen, ${bytes(file.size)}"
                            else -> bytes(file.size)
                        },
                        style = MaterialTheme.typography.labelSmall.tabular(), fontWeight = FontWeight.Normal, color = colors.onSurfaceVariant,
                    )
                }
            }
            if (cancel != null) Icon(painterResource(R.drawable.ic_close), contentDescription = null, Modifier.size(18.dp), tint = colors.onSurfaceVariant)
        }
        HmeljMenu(
            menu, { menu = false },
            listOf(MenuEntry(R.drawable.ic_open_with, "Öffnen", onClick = onOpen), MenuEntry(R.drawable.ic_forward, "Teilen", onClick = onShare), MenuEntry(R.drawable.ic_save, "Speichern", onClick = onSave)),
        )
    }
}

private suspend fun ensure(app: HmeljApplication, file: AttachmentEntity): LoadOutcome {
    val known = app.database.mails().attachment(file.mailId, file.position) ?: return LoadOutcome.STALE
    if (known.storedPath != null) {
        if (withContext(Dispatchers.IO) { File(known.storedPath).exists() }) return LoadOutcome.DONE
        app.database.mails().attachmentStored(file.mailId, file.position, null)
    }
    return app.content.loadAttachment(file.mailId, file.position)
}

private fun explain(outcome: LoadOutcome) = when (outcome) {
    LoadOutcome.FAILED -> "Der Server kann diesen Anhang nicht liefern"
    LoadOutcome.FULL -> "Das Handy ist fast voll"
    LoadOutcome.STALE -> "Der Anhang ist noch nicht bereit. Versuche es gleich noch einmal."
    else -> "Der Anhang ist nicht auf dem Handy und der Server antwortet nicht."
}

private suspend fun viewer(app: HmeljApplication, file: AttachmentEntity): Intent {
    val uri = withContext(Dispatchers.IO) { app.sharedFiles.share(file) }
    return Intent(Intent.ACTION_VIEW).setDataAndType(uri, SharedFiles.typeOf(file)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
}

private suspend fun sender(app: HmeljApplication, file: AttachmentEntity): Intent {
    val uri = withContext(Dispatchers.IO) { app.sharedFiles.share(file) }
    val send = Intent(Intent.ACTION_SEND).setType(SharedFiles.typeOf(file)).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    // Nur damit gilt das Leserecht auch für die Vorschau in der Auswahl.
    send.clipData = ClipData.newRawUri(null, uri)
    return send
}

private suspend fun save(app: HmeljApplication, mailId: Long, position: Int, target: Uri): Boolean = withContext(Dispatchers.IO) {
    val source = app.database.mails().attachment(mailId, position)?.storedPath
    try {
        val out = source?.let { app.contentResolver.openOutputStream(target, "wt") } ?: throw IOException("Kein Ziel")
        out.use { File(source).inputStream().use { from -> from.copyTo(it) } }
        true
    } catch (_: IOException) {
        // Eine halbe Datei wäre schlimmer als keine.
        runCatching { DocumentsContract.deleteDocument(app.contentResolver, target) }
        false
    } catch (_: SecurityException) {
        false
    }
}
