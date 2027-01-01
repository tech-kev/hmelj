package com.hmelj.app.ui.mail

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.Hyphens
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hmelj.app.R
import com.hmelj.app.data.session.DevicePrefs
import com.hmelj.app.ui.components.IconAction
import com.hmelj.app.ui.list.BarAction

/** Ein Eintrag eines Menüs. Null in einer Liste davon ist eine Linie. */
class MenuEntry(val icon: Int, val label: String, val detail: String? = null, val onClick: () -> Unit)

@Composable
fun HmeljMenu(open: Boolean, onClose: () -> Unit, entries: List<MenuEntry?>) {
    val colors = MaterialTheme.colorScheme
    // Im Dunkeln hebt sich ein Menü sonst nicht von der Mail darunter ab.
    val ground = if (isSystemInDarkTheme()) colors.surfaceContainerHighest else colors.surfaceContainerLow
    DropdownMenu(open, onClose, containerColor = ground, shape = MaterialTheme.shapes.medium, shadowElevation = 6.dp, tonalElevation = 0.dp) {
        for (entry in entries) {
            if (entry == null) {
                HorizontalDivider(Modifier.padding(vertical = 4.dp), color = colors.outlineVariant)
                continue
            }
            DropdownMenuItem(
                text = {
                    Column(Modifier.padding(vertical = 6.dp)) {
                        Text(entry.label, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
                        if (entry.detail != null) Text(entry.detail, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                    }
                },
                leadingIcon = { Icon(painterResource(entry.icon), contentDescription = null, Modifier.size(22.dp), tint = colors.onSurfaceVariant) },
                onClick = { onClose(); entry.onClick() },
            )
        }
    }
}

/** Textgröße der Mails, wirkt sofort auf alle. */
@Composable
fun TextSizeDialog(size: Int, onSize: (Int) -> Unit, onClose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("Textgröße in Mails", style = MaterialTheme.typography.titleLarge) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Column(Modifier.selectableGroup()) {
                    for ((value, label) in DevicePrefs.TEXT_SIZES) {
                        Row(
                            Modifier.fillMaxWidth().selectable(value == size, role = Role.RadioButton) { onSize(value) }.heightIn(min = 48.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(value == size, onClick = null)
                            Text(label, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
                        }
                    }
                }
                Text(
                    "So groß steht der Text dann in jeder Mail.", Modifier.padding(top = 12.dp),
                    style = MaterialTheme.typography.bodyLarge.copy(fontSize = size.sp, lineHeight = (size * 1.5f).sp), color = colors.onSurfaceVariant,
                )
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text("Fertig", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) } },
        containerColor = colors.surfaceContainerLow,
    )
}

/** Zu dieser Mail gibt es eine Antwort, die noch nicht verschickt ist. */
@Composable
fun StartedReplyLine(onOpen: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("Entwurf", style = MaterialTheme.typography.labelMedium, color = colors.error)
        Text("Angefangene Antwort", Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium, color = colors.onSurface)
        TextButton(onClick = onOpen) { Text("Weiterschreiben", style = MaterialTheme.typography.labelLarge, color = colors.onPrimaryContainer) }
    }
}

/** Unten fest: antworten, archivieren, zurückstellen, löschen. Gilt für die ganze Unterhaltung. */
@Composable
fun ActionBar(repliesToAll: Boolean, onReply: () -> Unit, onOther: () -> Unit, actions: List<BarAction>, modifier: Modifier = Modifier,
    /** Ein eigener Entwurf: Ihn beantwortet niemand, er geht weiter. */
    draft: Boolean = false,
) {
    val colors = MaterialTheme.colorScheme
    Row(modifier.padding(start = 16.dp, top = 10.dp, end = 10.dp, bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).height(IntrinsicSize.Min).heightIn(min = 52.dp).clip(MaterialTheme.shapes.medium).background(colors.primary),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                Modifier.weight(1f).fillMaxHeight().clickable(role = Role.Button, onClick = onReply).padding(start = 12.dp, top = 6.dp, bottom = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally), verticalAlignment = Alignment.CenterVertically,
            ) {
                // Bei großer Schrift braucht das Wort den Platz allein, sonst bricht es mittendrin um.
                if (LocalDensity.current.fontScale < 1.3f) Icon(painterResource(if (draft) R.drawable.ic_compose else if (repliesToAll) R.drawable.ic_reply_all else R.drawable.ic_reply), contentDescription = null, Modifier.size(20.dp), tint = colors.onPrimary)
                Text(if (draft) "Weiterschreiben" else if (repliesToAll) "Allen antworten" else "Antworten", style = MaterialTheme.typography.labelLarge.copy(hyphens = Hyphens.Auto), color = colors.onPrimary)
            }
            if (!draft) Box(Modifier.width(1.dp).height(28.dp).background(colors.onPrimary.copy(alpha = .35f)))
            if (!draft) Box(
                Modifier.width(48.dp).fillMaxHeight().clickable(role = Role.Button, onClick = onOther).semantics { contentDescription = "Andere Antwort" },
                contentAlignment = Alignment.Center,
            ) { Icon(painterResource(R.drawable.ic_chevron_up), contentDescription = null, Modifier.size(20.dp), tint = colors.onPrimary) }
        }
        Spacer(Modifier.width(4.dp))
        for (action in actions) IconAction(action.icon, action.label, action.onClick)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReplySheet(onClose: () -> Unit, entries: List<MenuEntry>) {
    val colors = MaterialTheme.colorScheme
    ModalBottomSheet(onDismissRequest = onClose, containerColor = colors.surfaceContainerLow, contentColor = colors.onSurface, tonalElevation = 0.dp, scrimColor = colors.scrim) {
        Column(Modifier.navigationBarsPadding().padding(bottom = 12.dp)) { for (entry in entries) SheetRow(entry, onClose) }
    }
}

@Composable
private fun SheetRow(entry: MenuEntry, onClose: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button) { onClose(); entry.onClick() }.heightIn(min = 56.dp).padding(horizontal = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(entry.icon), contentDescription = null, Modifier.size(22.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(entry.label, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface)
    }
}
