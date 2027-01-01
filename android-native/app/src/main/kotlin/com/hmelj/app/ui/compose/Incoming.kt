package com.hmelj.app.ui.compose

import android.content.Intent
import android.net.Uri
import android.os.BadParcelableException
import androidx.core.content.IntentCompat
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.compose.Mailto
import com.hmelj.app.data.compose.Prefill
import com.hmelj.app.data.compose.Recipients

/**
 * Was andere Apps herüberreichen: Geteiltes und `mailto:`. Alles davon ist fremde Eingabe. Es
 * landet im Editor und nirgends sonst, gesendet wird erst, wenn der Nutzer es tut. Ob eine
 * Datei überhaupt von außen kommt, prüft `DraftFiles.take`.
 */
object Incoming {
    data class Shared(val prefill: Prefill, val files: List<Uri>)

    fun open(app: HmeljApplication, intent: Intent) {
        val shared = read(intent) ?: return
        if (app.sessions.session.value == null) return app.messages.say("Melde dich erst an, dann teile es noch einmal")
        if (shared.files.isEmpty()) app.outgoing.write(shared.prefill) else app.outgoing.share(shared.prefill, shared.files)
    }

    fun read(intent: Intent): Shared? = try {
        when (intent.action) {
            Intent.ACTION_SENDTO, Intent.ACTION_VIEW -> intent.data?.toString()?.let(Mailto::parse)?.let { link ->
                Shared(merge(link, intent), emptyList())
            }
            Intent.ACTION_SEND -> Shared(merge(Prefill(), intent), listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)))
            Intent.ACTION_SEND_MULTIPLE -> Shared(merge(Prefill(), intent), IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty().filterNotNull().take(MOST_FILES))
            else -> null
        }
    } catch (_: BadParcelableException) {
        null
    } catch (_: ClassCastException) {
        null
    }

    /** Manche Apps schicken Betreff und Text neben dem Link. Steht beides da, gilt der Link. */
    private fun merge(link: Prefill, intent: Intent): Prefill {
        fun people(name: String) = Recipients.format(intent.getStringArrayExtra(name).orEmpty().filterNotNull().take(MOST_PEOPLE).flatMap(Recipients::parse).filter { !it.group })
        return Prefill(
            to = link.to.ifEmpty { people(Intent.EXTRA_EMAIL) }, cc = link.cc.ifEmpty { people(Intent.EXTRA_CC) }, bcc = link.bcc.ifEmpty { people(Intent.EXTRA_BCC) },
            subject = link.subject.ifEmpty { intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty().replace(Regex("[\\r\\n\\t]+"), " ").trim().take(LONGEST_LINE) },
            text = link.text.ifEmpty { intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty().replace("\r\n", "\n").take(LONGEST_TEXT) },
        )
    }

    private const val MOST_FILES = 100
    private const val MOST_PEOPLE = 100
    private const val LONGEST_LINE = 2_000
    private const val LONGEST_TEXT = 200_000
}
