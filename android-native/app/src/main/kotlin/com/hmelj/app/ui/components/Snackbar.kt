package com.hmelj.app.ui.components

import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/** Die Leiste über der Kontoleiste oder Aktionsleiste. */
@Composable
fun HmeljSnackbar(state: SnackbarHostState, modifier: Modifier = Modifier) {
    SnackbarHost(state, modifier) { data ->
        Snackbar(data, Modifier.padding(start = 4.dp, end = 4.dp).heightIn(min = 52.dp), shape = MaterialTheme.shapes.medium)
    }
}
