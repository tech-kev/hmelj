package com.hmelj.app.ui.list

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.hmelj.app.R

/** Wie [Chip], öffnet aber eine Auswahl. [selected]: Sie weicht von der Voreinstellung ab. */
@Composable
fun ChoiceChip(label: String, selected: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val text = if (selected) colors.onPrimary else colors.onSurface
    Box(Modifier.clickable(interactionSource = null, indication = null, role = Role.DropdownList, onClick = onClick).padding(vertical = 4.dp)) {
        Row(
            Modifier.heightIn(min = 40.dp).clip(MaterialTheme.shapes.small).background(if (selected) colors.primary else colors.surfaceContainerHighest).padding(start = 14.dp, end = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(label, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = text, maxLines = 1)
            Icon(painterResource(R.drawable.ic_chevron_down), contentDescription = null, Modifier.size(18.dp), tint = text)
        }
    }
}

/** 40 dp hoch gezeichnet, 48 dp hoch zu treffen. */
@Composable
fun Chip(label: String, selected: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Box(
        Modifier.toggleable(selected, interactionSource = null, indication = null, role = Role.Checkbox, onValueChange = { onClick() }).padding(vertical = 4.dp),
    ) {
        Box(
            Modifier.heightIn(min = 40.dp).clip(MaterialTheme.shapes.small).background(if (selected) colors.primary else colors.surfaceContainerHighest).padding(horizontal = 14.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(label, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = if (selected) colors.onPrimary else colors.onSurface)
        }
    }
}
