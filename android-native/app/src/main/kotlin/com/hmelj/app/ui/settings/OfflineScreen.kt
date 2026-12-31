package com.hmelj.app.ui.settings

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.os.storage.StorageManager
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.OfflineScope
import com.hmelj.app.data.session.DownloadChoice
import com.hmelj.app.data.storage.AccountProgress
import com.hmelj.app.data.storage.OfflineStatus
import com.hmelj.app.ui.components.AccountMark
import com.hmelj.app.ui.components.ActionButton
import com.hmelj.app.ui.components.NoticeBlock
import com.hmelj.app.ui.components.PageHeader
import com.hmelj.app.ui.components.ProgressBar
import java.text.NumberFormat
import java.util.Locale
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

@Composable
fun OfflineScreen(app: HmeljApplication, onBack: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val status by remember { app.offline.observe() }.collectAsStateWithLifecycle(null)
    val choice by app.prefs.download.collectAsStateWithLifecycle()
    val speed by app.content.perSecond.collectAsStateWithLifecycle()
    val starts by app.prefs.startTimes.collectAsStateWithLifecycle()
    var choosing by rememberSaveable { mutableStateOf<String?>(null) }

    Column(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PageHeader("Offline und Speicher", onBack)
        val now = status ?: return@Column
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom))
                .padding(horizontal = 20.dp).padding(bottom = 24.dp),
        ) {
            Text(
                "${number(now.stored)} von ${number(now.total)} Mails sind auf dem Handy", Modifier.padding(top = 8.dp, bottom = 16.dp),
                style = MaterialTheme.typography.headlineSmall, color = colors.onSurface,
            )
            ProgressBar(now.fraction(), 10.dp)
            if (choice == DownloadChoice.FULL && now.missing > 0) {
                NoticeBlock(
                    R.drawable.ic_alert, "Laden angehalten", "Das Handy ist fast voll. Schon Gespeichertes bleibt.", Modifier.padding(top = 16.dp), urgent = true,
                ) { TextButton(onClick = { openStorage(context) }) { Text("Speicher ansehen", style = MaterialTheme.typography.labelLarge, color = colors.onSurface) } }
            } else {
                Text(progressLine(now, choice, speed), Modifier.padding(top = 12.dp), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
            }
            if (now.missing > 0) {
                if (choice == DownloadChoice.ON) ActionButton("Anhalten", app.downloads::pause, Modifier.padding(top = 16.dp).fillMaxWidth(), filled = false)
                else ActionButton(if (choice == DownloadChoice.PAUSED || choice == DownloadChoice.FULL) "Weiter laden" else "Alles laden", app::startDownloads, Modifier.padding(top = 16.dp).fillMaxWidth())
            } else if (now.stored < now.total) {
                ActionButton("Noch einmal versuchen", app::startDownloads, Modifier.padding(top = 16.dp).fillMaxWidth(), filled = false)
            }

            Section("Je Konto")
            for (account in now.accounts) AccountLine(account) { choosing = account.account.id }
            Text(
                "Posteingänge zuerst, dann die neuesten Mails. Spam und Papierkorb kommen zuletzt.", Modifier.padding(top = 8.dp),
                style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
            )

            Section("Anhänge")
            Value("Automatisch laden", "Letzte 30 Tage", "Nur im WLAN, ältere beim Antippen")

            Section("Platz auf dem Handy")
            Value("Belegt jetzt", bytes(now.usedBytes))
            Value("Belegt am Ende, geschätzt", bytes(now.usedBytes + now.neededBytes))
            Value("Noch frei", bytes(now.freeBytes))

            if (starts.isNotEmpty()) {
                Section("Startzeit")
                Value(if (starts.size == 1) "Beim letzten Start" else "Mittel aus den letzten ${starts.size} Starts", "%.1f Sekunden".format(Locale.GERMANY, starts.average() / 1000))
            }
        }
        val chosen = now.accounts.firstOrNull { it.account.id == choosing }?.account
        if (chosen != null) {
            ScopeDialog(chosen, onClose = { choosing = null }) { scope ->
                choosing = null
                app.scope.launch { app.setOfflineScope(chosen.id, scope) }
            }
        }
    }
}

@Composable
private fun Section(title: String) = Text(
    title, Modifier.padding(top = 28.dp, bottom = 8.dp).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

@Composable
private fun Value(name: String, value: String, detail: String? = null) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 6.dp).semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(name, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        Text(value, style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"), color = colors.onSurfaceVariant)
    }
}

@Composable
private fun AccountLine(progress: AccountProgress, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = "Umfang ändern", onClick = onClick).padding(vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            AccountMark(progress.account.name, progress.account.color)
            Column(Modifier.weight(1f)) {
                Text(progress.account.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold, color = colors.onSurface)
                Text("${number(progress.stored)} von ${number(progress.total)}", style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"), color = colors.onSurfaceVariant)
            }
            Text(
                scopeName(progress.account.offlineScope),
                Modifier.background(colors.surfaceContainerHighest, MaterialTheme.shapes.small).padding(horizontal = 12.dp, vertical = 8.dp),
                style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = colors.onSurface,
            )
        }
        ProgressBar(if (progress.total == 0) 1f else progress.stored.toFloat() / progress.total, 6.dp)
    }
}

@Composable
private fun ScopeDialog(account: AccountEntity, onClose: () -> Unit, onChoose: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("${account.name} auf dem Handy", style = MaterialTheme.typography.titleLarge) },
        text = {
            Column {
                for (scope in listOf(OfflineScope.ALL, OfflineScope.YEAR, OfflineScope.NEWEST)) {
                    Row(
                        Modifier.fillMaxWidth().selectable(scope == account.offlineScope, role = Role.RadioButton) { onChoose(scope) }.heightIn(min = 48.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(scope == account.offlineScope, onClick = null)
                        Text(scopeName(scope), style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
                    }
                }
                HorizontalDivider(Modifier.padding(vertical = 8.dp), color = colors.outlineVariant)
                Text(
                    "Bei weniger verschwinden ältere Mailtexte vom Handy. In den Listen und am Server bleibt alles.",
                    style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                )
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text("Fertig", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) } },
        containerColor = colors.surfaceContainerLow,
    )
}

private fun openStorage(context: Context) {
    try {
        context.startActivity(Intent(StorageManager.ACTION_MANAGE_STORAGE))
    } catch (_: ActivityNotFoundException) {
        // Nicht jedes Gerät hat die Seite.
    }
}

private fun OfflineStatus.fraction() = if (total == 0) 0f else stored.toFloat() / total

private fun progressLine(status: OfflineStatus, choice: DownloadChoice, speed: Double?): String {
    if (status.total == 0) return "Die Listen kommen gerade erst an."
    if (status.missing == 0) {
        val unreadable = status.total - status.stored
        return if (unreadable == 0) "Alles da." else "Fertig. $unreadable ${if (unreadable == 1) "Mail ließ" else "Mails ließen"} sich nicht laden. hmelj versucht es täglich noch einmal."
    }
    val percent = "${(status.fraction() * 100).toInt()} %"
    return when {
        choice != DownloadChoice.ON -> "$percent. Neue Mails kommen trotzdem mit Text an."
        speed == null -> "$percent. Weiter geht es, sobald WLAN und Server da sind."
        else -> "$percent, noch ${duration(status.missing / speed)} im WLAN. Läuft weiter, auch wenn hmelj geschlossen ist."
    }
}

fun duration(seconds: Double): String {
    val minutes = seconds / 60
    return when {
        minutes < 1 -> "weniger als eine Minute"
        minutes < 1.5 -> "etwa eine Minute"
        minutes < 55 -> "etwa ${minutes.roundToInt()} Minuten"
        minutes < 90 -> "etwa eine Stunde"
        else -> "etwa ${(minutes / 60).roundToInt()} Stunden"
    }
}

fun scopeName(scope: String) = when (scope) {
    OfflineScope.YEAR -> "Letzte 12 Monate"
    OfflineScope.NEWEST -> "Nur neueste"
    else -> "Alles"
}

fun number(value: Int): String = NumberFormat.getIntegerInstance(Locale.GERMANY).format(value)

/** Wie im Entwurf: „4,8 GB“, ab 10 ohne Nachkommastelle. */
fun bytes(value: Long): String {
    val (size, unit) = when {
        value >= 1_000_000_000 -> value / 1e9 to "GB"
        value >= 1_000_000 -> value / 1e6 to "MB"
        else -> value / 1e3 to "KB"
    }
    return (if (size >= 10) "%.0f %s" else "%.1f %s").format(Locale.GERMANY, size, unit)
}
