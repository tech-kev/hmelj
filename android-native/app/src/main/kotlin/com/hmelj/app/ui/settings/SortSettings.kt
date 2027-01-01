package com.hmelj.app.ui.settings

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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.HmeljApplication
import com.hmelj.app.R
import com.hmelj.app.data.session.AfterRemoval
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.data.session.SwipeAction
import com.hmelj.app.ui.components.PageHeader
import com.hmelj.app.ui.components.PageSurface
import com.hmelj.app.ui.list.serverSettings
import com.hmelj.app.ui.list.swipeLook
import com.hmelj.app.ui.mail.NEEDS_CONNECTION
import com.hmelj.app.ui.mail.TextSizeDialog
import com.hmelj.app.ui.sort.MessageBar
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Grund, Kopf und rollende Listenfläche einer Einstellungsseite. */
@Composable
fun SettingsPage(app: HmeljApplication, title: String, onBack: () -> Unit, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PageHeader(title, onBack)
        PageSurface(Modifier.weight(1f)) {
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom)).padding(top = 8.dp, bottom = 24.dp)) { content() }
            MessageBar(app.messages, Modifier.align(Alignment.BottomCenter).navigationBarsPadding())
        }
    }
}

@Composable
fun SettingsHeading(text: String) = Text(
    text, Modifier.padding(start = 20.dp, end = 20.dp, top = 20.dp, bottom = 4.dp).semantics { heading() }, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
)

/** Eine Auswahl aus Punkten direkt auf der Seite. */
@Composable
internal fun <T> Choices(options: List<Pair<T, String>>, chosen: T, onChoose: (T) -> Unit, leading: (@Composable (T) -> Unit)? = null) {
    Column(Modifier.selectableGroup()) {
        for ((value, label) in options) {
            Row(
                Modifier.fillMaxWidth().selectable(value == chosen, role = Role.RadioButton) { onChoose(value) }.heightIn(min = 52.dp).padding(horizontal = 20.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(value == chosen, onClick = null)
                Text(label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface)
                leading?.invoke(value)
            }
        }
    }
}

private val SWIPES = listOf(
    SwipeAction.ARCHIVE to "Archivieren", SwipeAction.DELETE to "Löschen", SwipeAction.READ to "Gelesen oder ungelesen", SwipeAction.SNOOZE to "Zurückstellen", SwipeAction.NONE to "Nichts",
)

@Composable
fun SwipesScreen(app: HmeljApplication, onBack: () -> Unit) {
    val left by app.prefs.swipeLeft.collectAsStateWithLifecycle()
    val right by app.prefs.swipeRight.collectAsStateWithLifecycle()
    SettingsPage(app, "Wischgesten", onBack) {
        SettingsHeading("Von rechts nach links")
        Preview(left, toLeft = true)
        Choices(SWIPES, left, app.prefs::setSwipeLeft)
        SettingsHeading("Von links nach rechts")
        Preview(right, toLeft = false)
        Choices(SWIPES, right, app.prefs::setSwipeRight)
        Text(
            "Gilt nur auf diesem Handy.", Modifier.padding(horizontal = 20.dp, vertical = 12.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** Eine halb weggezogene Zeile, so wie sie in der Liste aussieht. */
@Composable
private fun Preview(action: SwipeAction, toLeft: Boolean) {
    val colors = MaterialTheme.colorScheme
    val look = swipeLook(action, seen = false, role = null)
    val row = @Composable { modifier: Modifier ->
        Row(modifier.background(colors.surfaceContainerLow).padding(horizontal = 16.dp, vertical = 14.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(36.dp).background(colors.surfaceContainerHighest, CircleShape))
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.fillMaxWidth(.6f).size(10.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.extraSmall))
                Box(Modifier.fillMaxWidth(.9f).size(10.dp).background(colors.surfaceContainerHighest, MaterialTheme.shapes.extraSmall))
            }
        }
    }
    val side = @Composable { modifier: Modifier ->
        if (look != null) Row(modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            val icon = @Composable { Icon(painterResource(look.icon), contentDescription = null, Modifier.size(24.dp), tint = look.strongInk) }
            if (!toLeft) icon()
            Text(look.label, style = MaterialTheme.typography.labelLarge, color = look.strongInk)
            if (toLeft) icon()
        }
    }
    Row(
        Modifier.padding(horizontal = 20.dp, vertical = 6.dp).fillMaxWidth().clip(MaterialTheme.shapes.medium).background(look?.strongGround ?: colors.surfaceContainerHighest).padding(1.dp)
            .clip(MaterialTheme.shapes.medium).clearAndSetSemantics {},
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (!toLeft) side(Modifier)
        row(Modifier.weight(1f))
        if (toLeft) side(Modifier)
    }
}

@Composable
fun ReadingScreen(app: HmeljApplication, onBack: () -> Unit) {
    val after by app.prefs.afterRemoval.collectAsStateWithLifecycle()
    val size by app.prefs.textSize.collectAsStateWithLifecycle()
    val settings by remember { serverSettings(app) }.collectAsStateWithLifecycle(null)
    var sizes by rememberSaveable { mutableStateOf(false) }
    SettingsPage(app, "Lesen", onBack) {
        SettingsHeading("Nach dem Archivieren oder Löschen")
        Choices(listOf(AfterRemoval.LIST to "Zurück zur Liste", AfterRemoval.NEXT to "Nächste Mail"), after, app.prefs::setAfterRemoval)
        SettingsHeading("Anzeige")
        SettingsLine(R.drawable.ic_text_size, "Textgröße in Mails", DevicePrefs.TEXT_SIZES.firstOrNull { it.first == size }?.second, onClick = { sizes = true })
        val known = settings ?: return@SettingsPage
        SettingsHeading("Als gelesen markieren")
        Text("Gilt auch am Desktop", Modifier.padding(horizontal = 20.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val now = ReadMark.of(known.autoMarkRead, known.autoMarkReadDelay)
        Choices((listOf(ReadMark.AtOnce, ReadMark.After(2.0), ReadMark.ByHand) + now).distinct().map { it to it.label }, now, { chosen ->
            if (app.link.offlineSince.value != null) return@Choices app.messages.say(NEEDS_CONNECTION)
            app.scope.launch { if (!app.sync.changeSettings(chosen.change())) app.messages.say("Das hat der Server nicht übernommen") }
        })
    }
    if (sizes) TextSizeDialog(size, app.prefs::setTextSize) { sizes = false }
}

/** Wann eine geöffnete Mail als gelesen gilt, wie es der Server speichert. */
sealed interface ReadMark {
    val label: String

    fun change(): JsonObject

    data object AtOnce : ReadMark {
        override val label = "Sofort"

        override fun change() = JsonObject(mapOf("autoMarkRead" to JsonPrimitive("immediate")))
    }

    data class After(val seconds: Double) : ReadMark {
        override val label = "Nach ${if (seconds % 1 == 0.0) "${seconds.toInt()}" else "$seconds".replace('.', ',')} Sekunden"

        override fun change() = JsonObject(mapOf("autoMarkRead" to JsonPrimitive("delay"), "autoMarkReadDelay" to JsonPrimitive(seconds)))
    }

    data object ByHand : ReadMark {
        override val label = "Nur von Hand"

        override fun change() = JsonObject(mapOf("autoMarkRead" to JsonPrimitive("manual")))
    }

    companion object {
        fun of(mode: String, seconds: Double): ReadMark = when (mode) {
            "never", "manual" -> ByHand
            "delay" -> if (seconds <= 0) AtOnce else After(seconds)
            else -> AtOnce
        }
    }
}
