package com.hmelj.app.ui.settings

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.db.AccountEntity
import com.hmelj.app.data.db.FolderEntity
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.data.session.DownloadChoice
import com.hmelj.app.sync.MailSync
import com.hmelj.app.ui.components.AccountMark
import com.hmelj.app.ui.components.ActionButton
import com.hmelj.app.ui.components.HmeljSnackbar
import com.hmelj.app.ui.components.NoticeBlock
import com.hmelj.app.ui.components.PageHeader
import com.hmelj.app.ui.list.MailDates
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

/** Wie verlässlich neue Mails gerade gemeldet werden. */
enum class PushState { OFF, RESTRICTED, WAITING, READY }

/** Schaut bei jeder Rückkehr aus den Einstellungen von Android neu nach. */
@Composable
fun pushState(app: HmeljApplication): PushState {
    var looks by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { looks++ }
    val connected by app.live.connected.collectAsStateWithLifecycle()
    var waiting by remember { mutableStateOf(false) }
    // Ein kurzer Neuaufbau ist keine Meldung wert.
    LaunchedEffect(connected) {
        if (!connected) delay(5_000)
        waiting = !connected
    }
    return remember(looks, waiting) {
        when {
            !app.push.allowed() -> PushState.OFF
            !app.push.unrestricted() -> PushState.RESTRICTED
            waiting -> PushState.WAITING
            else -> PushState.READY
        }
    }
}

fun pushSummary(state: PushState) = when (state) {
    PushState.OFF -> "Ausgeschaltet"
    PushState.RESTRICTED -> "Kommen vielleicht zu spät"
    PushState.WAITING -> "Gerade keine Verbindung zum Server"
    PushState.READY -> "Neue Mails kommen sofort an"
}

/** Fragt einmal um Erlaubnis und weist danach auf das Akkusparen hin, solange der Nutzer das nicht weglegt. */
@Composable
fun PushNotice(modifier: Modifier, ready: Boolean) {
    val context = LocalContext.current
    val app = context.applicationContext as HmeljApplication
    var answered by remember { mutableStateOf(app.push.prefs.asked) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        app.push.update()
        answered = true
    }
    val download by app.prefs.download.collectAsStateWithLifecycle()
    LaunchedEffect(ready, download) {
        if (!ready || app.push.prefs.asked) return@LaunchedEffect
        // Immer nur eine Frage auf einmal: Zuerst kommt die nach dem Laden aller Mails.
        if (download == DownloadChoice.ASK && app.offline.read().missing > 0) return@LaunchedEffect
        delay(1_500)
        app.push.prefs.asked = true
        if (app.push.allowed()) answered = true else ask.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
    val later by app.push.prefs.batteryLater.collectAsStateWithLifecycle()
    if (answered && !later && ready && pushState(app) == PushState.RESTRICTED) {
        NoticeBlock(R.drawable.ic_bell, RESTRICTED_TITLE, RESTRICTED_TEXT, modifier) {
            ActionButton("Akkusparen ausnehmen", { allowBackground(context) }, Modifier.weight(1f, fill = false))
            TextButton(onClick = app.push.prefs::postponeBattery) { Text("Später", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onPrimaryContainer) }
        }
    }
}

@Composable
fun NotificationsScreen(app: HmeljApplication, onBack: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    val accounts by remember { app.database.accounts().observeAll() }.collectAsStateWithLifecycle(emptyList())
    val folders by remember { app.database.folders().observeAll() }.collectAsStateWithLifecycle(emptyList())
    val mutes by remember { app.database.accounts().observeDocument(MailSync.FOLDER_MUTES) }.collectAsStateWithLifecycle(null)
    val silent by app.push.prefs.silent.collectAsStateWithLifecycle()
    val showContent by app.push.prefs.showContent.collectAsStateWithLifecycle()
    val last by app.push.prefs.lastShown.collectAsStateWithLifecycle()
    val state = pushState(app)
    val say: (String) -> Unit = { text ->
        scope.launch {
            snackbar.currentSnackbarData?.dismiss()
            snackbar.showSnackbar(text)
        }
    }
    Box(Modifier.fillMaxSize().background(colors.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        Column {
            PageHeader("Benachrichtigungen", onBack)
            Column(
                Modifier.weight(1f).verticalScroll(rememberScrollState()).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).padding(bottom = 24.dp),
            ) {
                StateBlock(state, last, context)
                Heading("Konten")
                for (account in accounts) SwitchLine(
                    account.name, account.address, account.id !in silent, { app.push.prefs.setSilent(account.id, !it) }, leading = { AccountMark(account.name, account.color) },
                )
                val muted = remember(mutes, accounts, folders) { mutedFolders(mutes, accounts, folders, System.currentTimeMillis()) }
                if (muted.isNotEmpty()) {
                    Heading("Stumme Ordner")
                    for (entry in muted) MutedLine(entry) {
                        scope.launch {
                            if (!app.sync.unmute(entry.accountId, entry.path)) say(if (app.link.offlineSince.value != null) NEEDS_CONNECTION else "Das hat der Server nicht übernommen")
                        }
                    }
                }
                Heading("Anzeige")
                SwitchLine("Betreff und Vorschau zeigen", if (showContent) null else "Es steht nur da, in welchem Konto eine Mail ankam", showContent, app.push.prefs::setShowContent)
                SettingsLine(R.drawable.ic_bell, "Ton und Vibration", "In den Einstellungen von Android", onClick = { openNotificationSettings(context) })
                SettingsLine(R.drawable.ic_external, "Ruhezeiten", "Im Browser, gelten auch am Desktop", onClick = {
                    val server = app.sessions.session.value?.server
                    if (server == null || app.link.offlineSince.value != null) say(NEEDS_CONNECTION) else open(context, Intent(Intent.ACTION_VIEW, Uri.parse(server)))
                })
                SettingsLine(R.drawable.ic_check, "Testbenachrichtigung senden", null, onClick = {
                    if (state == PushState.OFF) say("Benachrichtigungen sind in Android ausgeschaltet")
                    else scope.launch { say(if (app.sync.sendTest()) "Sie kommt in wenigen Sekunden" else NEEDS_CONNECTION) }
                })
            }
        }
        HmeljSnackbar(snackbar, Modifier.align(Alignment.BottomCenter).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)))
    }
}

@Composable
private fun StateBlock(state: PushState, last: Long?, context: Context) {
    val modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
    val latest = last?.let { "Zuletzt ${moment(it)}." }
    when (state) {
        PushState.OFF -> NoticeBlock(R.drawable.ic_bell_off, "Benachrichtigungen sind aus", "Android zeigt nichts von hmelj. Neue Mails siehst du erst, wenn du die App öffnest.", modifier, urgent = true) {
            ActionButton("In Android einschalten", { openNotificationSettings(context) })
        }
        PushState.RESTRICTED -> NoticeBlock(R.drawable.ic_alert, RESTRICTED_TITLE, RESTRICTED_TEXT, modifier, urgent = true) {
            ActionButton("Akkusparen ausnehmen", { allowBackground(context) })
        }
        PushState.WAITING -> NoticeBlock(
            R.drawable.ic_wifi_off, "Gerade keine Verbindung zum Server", listOfNotNull("Neue Mails kommen, sobald er wieder antwortet.", latest).joinToString(" "), modifier,
        )
        PushState.READY -> NoticeBlock(R.drawable.ic_bell, "Neue Mails kommen sofort an", latest ?: "Bisher kam noch keine Benachrichtigung.", modifier)
    }
}

@Composable
private fun Heading(text: String) = Text(
    text, Modifier.padding(start = 20.dp, end = 20.dp, top = 20.dp, bottom = 4.dp).semantics { heading() },
    style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

@Composable
private fun SwitchLine(title: String, detail: String?, on: Boolean, onChange: (Boolean) -> Unit, leading: (@Composable () -> Unit)? = null) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().toggleable(on, role = Role.Switch, onValueChange = onChange).heightIn(min = 60.dp).padding(horizontal = 20.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        Switch(on, onCheckedChange = null)
    }
}

data class MutedFolder(val accountId: String, val path: String, val name: String, val account: String, val until: Long)

/** Nur was noch stumm ist: Der Server räumt abgelaufene erst beim nächsten Ändern weg. */
fun mutedFolders(json: String?, accounts: List<AccountEntity>, folders: List<FolderEntity>, now: Long): List<MutedFolder> {
    val all = json?.let { ServerJson.parseToJsonElement(it) as? JsonObject } ?: return emptyList()
    return accounts.flatMap { account ->
        (all[account.id] as? JsonObject).orEmpty().mapNotNull { (path, value) ->
            val until = (value as? JsonPrimitive)?.longOrNull?.takeIf { it > now } ?: return@mapNotNull null
            MutedFolder(account.id, path, folders.firstOrNull { it.accountId == account.id && it.path == path }?.name ?: path, account.name, until)
        }
    }
}

@Composable
private fun MutedLine(entry: MutedFolder, onUnmute: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(start = 20.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_bell_off), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant)
        Column(Modifier.weight(1f)) {
            Text(entry.name, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            Text(
                "${entry.account}, bis ${moment(entry.until)}", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
            )
        }
        TextButton(onClick = onUnmute) { Text("Wieder melden", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) }
    }
}

/** Mitten im Satz: „heute, 09:38“. */
private fun moment(time: Long) = MailDates(LocalDate.now(), ZoneId.systemDefault()).full(time).replace("Heute", "heute").replace("Gestern", "gestern")

private fun openNotificationSettings(context: Context) =
    open(context, Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))

/** Google erlaubt die direkte Frage nur manchen Apps im Play Store. hmelj kommt von GitHub und hat keinen anderen Weg, eine Mail sofort zu melden. */
@SuppressLint("BatteryLife")
private fun allowBackground(context: Context) {
    val app = context.applicationContext as HmeljApplication
    val self = Uri.fromParts("package", context.packageName, null)
    val battery = context.getSystemService(android.os.PowerManager::class.java).isIgnoringBatteryOptimizations(app.packageName)
    // Ist das Akkusparen schon aus und Android bremst trotzdem, steht der Schalter dazu auf der Seite der App.
    open(context, Intent(if (battery) Settings.ACTION_APPLICATION_DETAILS_SETTINGS else Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, self))
}

private fun open(context: Context, intent: Intent) {
    try {
        context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
        // Nicht jedes Gerät hat die Seite.
    }
}

private const val RESTRICTED_TITLE = "Neue Mails kommen vielleicht zu spät"
private const val RESTRICTED_TEXT = "Android darf hmelj schlafen legen, um Akku zu sparen."
