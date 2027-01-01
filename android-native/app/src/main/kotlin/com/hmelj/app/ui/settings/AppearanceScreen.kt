package com.hmelj.app.ui.settings

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.session.LockDelay
import com.hmelj.app.data.session.ThemeChoice
import com.hmelj.app.ui.BrowserPage
import kotlinx.coroutines.launch

@Composable
fun AppearanceScreen(app: HmeljApplication, onBack: () -> Unit) {
    val context = LocalContext.current
    val theme by app.prefs.theme.collectAsStateWithLifecycle()
    val darken by app.prefs.darkenMails.collectAsStateWithLifecycle()
    val counter by app.push.prefs.showCounter.collectAsStateWithLifecycle()
    val choices = remember { ServerChoices(app) }
    val known = rememberServerSettings(app, choices)
    SettingsPage(app, "Darstellung", onBack) {
        SettingsHeading("Farbschema")
        Segments(ThemeChoice.entries.map { it to it.label }, theme) {
            app.prefs.setTheme(it)
            it.apply(context)
        }
        SwitchLine("Helle Mails abdunkeln", "Nur im dunklen Farbschema. Je Mail im Menü umschaltbar.", darken, app.prefs::setDarkenMails)
        SettingsHeading("Mailliste")
        if (known != null) {
            SwitchLine("Unterhaltungen zusammenfassen", EVERYWHERE, known.conversationView, { choices.change("conversationView", it) })
            SwitchLine("„Alle Eingänge“ zeigen", "Auch „Alle gesendeten“. $EVERYWHERE", known.unifiedInbox, { choices.change("unifiedInbox", it) })
            SwitchLine("Tagesüberschriften", EVERYWHERE, known.listGroupByDay, { choices.change("listGroupByDay", it) })
        }
        SwitchLine("Zähler am App-Symbol", "Ungelesene in allen Posteingängen", counter, {
            app.push.prefs.setShowCounter(it)
            app.push.notifier.recount()
        })
        SettingsHeading("Schrift")
        SettingsLine(R.drawable.ic_text_size, "Schriftgröße", "Folgt der Einstellung von Android", leaves = true) { openDisplaySettings(context) }
    }
}

private fun openDisplaySettings(context: Context) {
    try {
        context.startActivity(Intent(Settings.ACTION_DISPLAY_SETTINGS))
    } catch (_: ActivityNotFoundException) {
        // Nicht jedes Gerät hat die Seite.
    }
}

@Composable
fun LockSettingsScreen(app: HmeljApplication, onBack: () -> Unit) {
    val on by app.lock.enabled.collectAsStateWithLifecycle()
    val delay by app.lock.delay.collectAsStateWithLifecycle()
    // Wer erst in Android eine Bildschirmsperre einrichtet und zurückkommt, soll den Schalter benutzen können.
    var looks by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { looks++ }
    val secure = remember(looks) { app.lock.deviceIsSecure() }
    SettingsPage(app, "App-Sperre", onBack) {
        SwitchLine(
            "hmelj sperren", if (secure) "Öffnet nur mit Fingerabdruck, Gesicht oder der PIN des Handys" else "Richte zuerst eine Bildschirmsperre in Android ein",
            on && secure, { lock(app, it) }, enabled = secure,
        )
        if (on && secure) {
            SettingsHeading("Sperren nach dem Verlassen")
            Choices(LockDelay.entries.map { it to it.label }, delay, app.lock::setDelay)
        }
        SettingsNote("Benachrichtigungen nennen dann nur das Konto, nicht Absender und Betreff. In der App-Übersicht von Android ist der Inhalt verdeckt.")
    }
}

/** Auch was Android gerade schon zeigt, verrät ab jetzt nichts mehr. */
internal fun lock(app: HmeljApplication, on: Boolean) {
    app.lock.setEnabled(on)
    if (on) app.scope.launch { app.push.notifier.hideShown() }
}

/** In der Reihenfolge des Entwurfs. */
internal val BROWSER_PAGES = listOf(
    BrowserEntry(R.drawable.ic_mail, "Mailkonten", BrowserPage.ACCOUNTS),
    BrowserEntry(R.drawable.ic_filter, "Filter und Betreffregeln", BrowserPage.FILTERS),
    BrowserEntry(R.drawable.ic_signature, "Identitäten und Vorlagen", BrowserPage.IDENTITIES),
    BrowserEntry(R.drawable.ic_snooze, "Ruhezeiten", BrowserPage.QUIET_HOURS),
    BrowserEntry(R.drawable.ic_sun, "Abwesenheitsnotiz", BrowserPage.ACCOUNTS),
    BrowserEntry(R.drawable.ic_bookmark, "Heute", BrowserPage.TODAY),
    BrowserEntry(R.drawable.ic_calendar, "Kalender", BrowserPage.CALENDAR),
    BrowserEntry(R.drawable.ic_contacts, "Kontakte", BrowserPage.CONTACTS),
    BrowserEntry(R.drawable.ic_receipt, "Newsletter", BrowserPage.NEWSLETTERS),
    BrowserEntry(R.drawable.ic_attachment, "Alle Anhänge", BrowserPage.ATTACHMENTS),
    BrowserEntry(R.drawable.ic_analytics, "Analyse", BrowserPage.ANALYTICS),
    BrowserEntry(R.drawable.ic_shield, "Sicherheit", BrowserPage.SECURITY),
    BrowserEntry(R.drawable.ic_tune, "Verwaltung und Protokoll", BrowserPage.ADMIN),
)
