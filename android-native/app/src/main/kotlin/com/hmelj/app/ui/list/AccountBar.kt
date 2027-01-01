package com.hmelj.app.ui.list

import android.content.res.Configuration
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hmelj.app.R
import com.hmelj.app.ui.components.AccountMark
import com.hmelj.app.ui.components.AllAccountsMark
import com.hmelj.app.ui.theme.HmeljTheme
import com.hmelj.app.ui.theme.limited

/** Die Konten am Daumen. Passen sie nicht mit je 60 dp nebeneinander, rollen sie seitlich.
 *  „Ordner“ bleibt immer rechts stehen. Im Querformat fehlen die Namen. */
@Composable
fun AccountBar(state: ListState, foldersOpen: Boolean, onAccount: (String?) -> Unit, onFolders: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val compact = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    Column(Modifier.background(colors.background)) {
        HorizontalDivider(color = colors.outlineVariant)
        BoxWithConstraints(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom))) {
            val showAll = state.showAll
            val entries = state.accounts.size + if (showAll) 1 else 0
            val room = maxWidth - 13.dp
            val folders = maxOf(room / (entries + 1), FOLDERS_MIN)
            val width = maxOf((room - folders) / entries.coerceAtLeast(1), MIN_WIDTH)
            Row(Modifier.padding(horizontal = 6.dp).heightIn(min = if (compact) 56.dp else 75.dp).height(IntrinsicSize.Min)) {
                Row(Modifier.weight(1f).horizontalScroll(rememberScrollState())) {
                    if (showAll) {
                        AccountEntry("Alle", 0, state.account == null, compact, width, { onAccount(null) }) { AllAccountsMark() }
                    }
                    for (account in state.accounts) {
                        AccountEntry(
                            account.name, state.unreadByAccount[account.id] ?: 0, state.account?.id == account.id, compact, width,
                            { onAccount(account.id) },
                        ) { AccountMark(account.name, account.color) }
                    }
                }
                VerticalDivider(Modifier.fillMaxHeight().padding(vertical = 8.dp), color = colors.outlineVariant)
                Entry(
                    "Ordner", foldersOpen, compact,
                    Modifier.width(folders).toggleable(foldersOpen, role = Role.Button, onValueChange = { onFolders() }),
                ) {
                    val icon = if (foldersOpen) R.drawable.ic_chevron_down else R.drawable.ic_folder
                    Icon(painterResource(icon), contentDescription = if (compact) "Ordner" else null, Modifier.size(24.dp), tint = colors.onSurface)
                }
            }
        }
    }
}

@Composable
private fun AccountEntry(
    name: String, unread: Int, selected: Boolean, compact: Boolean, width: Dp, onClick: () -> Unit, mark: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val visible = remember { BringIntoViewRequester() }
    LaunchedEffect(selected) { if (selected) visible.bringIntoView() }
    Entry(
        name, selected, compact,
        Modifier.bringIntoViewRequester(visible).width(width).selectable(selected, role = Role.Tab, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = if (unread > 0) "$name, $unread ungelesen" else name },
    ) {
        mark()
        if (unread > 0) {
            Text(
                if (unread > 99) "99+" else "$unread",
                // Mehr Ziffern wachsen nach außen, sonst läge der Zähler auf dem Buchstaben.
                Modifier.align(Alignment.TopEnd).offset(x = if (unread > 99) 9.dp else if (unread > 9) 6.dp else 2.dp, y = (-4).dp)
                    .background(colors.background, RoundedCornerShape(12.dp)).padding(2.dp)
                    .background(colors.onSurface, RoundedCornerShape(10.dp)).defaultMinSize(minWidth = 20.dp)
                    .padding(horizontal = if (unread > 99) 4.dp else 5.dp, vertical = 2.dp).clearAndSetSemantics {},
                style = HmeljTheme.badge.limited(if (unread > 99) 1f else 1.17f), color = colors.surfaceContainerLow, textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
private fun Entry(label: String, selected: Boolean, compact: Boolean, modifier: Modifier, mark: @Composable BoxScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column(modifier.fillMaxHeight().padding(top = 8.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Box(
            // Der Rahmen ist eine Fläche dahinter: Ein gezeichneter liefe über den Zähler.
            Modifier.size(60.dp, 40.dp)
                .then(if (selected) Modifier.background(colors.primary, RoundedCornerShape(14.dp)).padding(2.dp).background(colors.primaryContainer, RoundedCornerShape(12.dp)).wrapContentSize(unbounded = true).size(60.dp, 40.dp) else Modifier),
            contentAlignment = Alignment.Center, content = mark,
        )
        if (!compact) {
            // Alle Namen gleich groß: höchstens 16 sp, und ein zu langer wird gekürzt.
            Text(
                label, Modifier.fillMaxWidth().padding(horizontal = 2.dp), style = MaterialTheme.typography.labelSmall, fontSize = minOf(13f, 16f / LocalDensity.current.fontScale).sp,
                fontWeight = if (selected) FontWeight.Bold else null, color = if (selected) colors.onSurface else colors.onSurfaceVariant,
                maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center,
            )
        }
    }
}

private val MIN_WIDTH = 60.dp

/** Damit der Rahmen frei steht. */
private val FOLDERS_MIN = 68.dp
