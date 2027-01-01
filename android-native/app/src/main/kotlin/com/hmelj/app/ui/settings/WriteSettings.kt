package com.hmelj.app.ui.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.ui.BrowserPage

/** Was beim Schreiben gilt. Alles davon verwaltet der Server, damit es überall gleich ist. */
@Composable
fun WritingScreen(app: HmeljApplication, onBack: () -> Unit) {
    val choices = remember { ServerChoices(app) }
    val known = rememberServerSettings(app, choices)
    SettingsPage(app, "Schreiben", onBack) {
        SettingsNote(EVERYWHERE)
        if (known != null) {
            SettingsHeading("Senden zurücknehmen")
            // Am Desktop sind auch andere Zeiten möglich, die gewählte steht immer mit da.
            Segments((listOf(0, 10, 20, 30) + known.undoSendSeconds).distinct().sorted().map { it to if (it == 0) "Aus" else "$it s" }, known.undoSendSeconds) { choices.change("undoSendSeconds", it) }
            SettingsNote("So lange wartet die Mail und lässt sich zurückholen.")
            SettingsHeading("Vor dem Senden nachfragen")
            SwitchLine("Wenn der Betreff fehlt", null, known.subjectReminder, { choices.change("subjectReminder", it) })
            SwitchLine("Wenn ein Anhang fehlt", "Der Text erwähnt einen Anhang, es ist aber keiner dabei", known.attachmentReminder, { choices.change("attachmentReminder", it) })
            SwitchLine("Wenn andere wegfallen", "Die Antwort ginge nur an eine Person", known.replyAllNudge, { choices.change("replyAllNudge", it) })
            SettingsHeading("Zitat beim Antworten")
            Choices(listOf("below" to "Unter dem Text", "above" to "Über dem Text", "none" to "Ohne"), known.replyQuotePosition.takeIf { it == "above" || it == "none" } ?: "below", { choices.change("replyQuotePosition", it) })
            SettingsHeading("Lesebestätigung")
            SwitchLine("Immer Lesebestätigung anfordern", null, known.requestReadReceipt, { choices.change("requestReadReceipt", it) })
        }
        BrowserBlock(
            app, listOf(BrowserEntry(R.drawable.ic_signature, "Identitäten und Signaturen", BrowserPage.IDENTITIES), BrowserEntry(R.drawable.ic_format, "Vorlagen", BrowserPage.TEMPLATES)),
        )
    }
}
