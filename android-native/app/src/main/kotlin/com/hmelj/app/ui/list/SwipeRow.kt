package com.hmelj.app.ui.list

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerId
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChangeIgnoreConsumed
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.hmelj.app.R
import com.hmelj.app.data.db.FolderRole
import com.hmelj.app.data.session.SwipeAction
import com.hmelj.app.ui.theme.HmeljTheme
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Was eine Geste an dieser Zeile tut, mit Namen und Farben. */
class SwipeLook(val icon: Int, val label: String, val ground: Color, val ink: Color, val strongGround: Color, val strongInk: Color)

@Composable
fun swipeLook(action: SwipeAction, seen: Boolean, role: String?): SwipeLook? {
    val colors = MaterialTheme.colorScheme
    val own = HmeljTheme.colors
    return when (action) {
        SwipeAction.ARCHIVE -> SwipeLook(R.drawable.ic_archive, "Archivieren", own.okContainer, own.ok, own.ok, own.onOk)
        SwipeAction.DELETE -> SwipeLook(R.drawable.ic_trash, if (role == FolderRole.TRASH) "Endgültig löschen" else "Löschen", colors.errorContainer, colors.error, colors.error, colors.onError)
        SwipeAction.READ -> SwipeLook(if (seen) R.drawable.ic_unread else R.drawable.ic_mail_open, if (seen) "Ungelesen" else "Gelesen", colors.primaryContainer, colors.onPrimaryContainer, colors.primary, colors.onPrimary)
        SwipeAction.SNOOZE -> SwipeLook(R.drawable.ic_snooze, "Zurückstellen", colors.tertiaryContainer, colors.onTertiaryContainer, colors.onTertiaryContainer, colors.surfaceContainerLow)
        SwipeAction.NONE -> null
    }
}

/** Was in dieser Ansicht nicht geht, verhält sich wie „Nichts“. */
fun allowedSwipe(action: SwipeAction, role: String?, inArchive: Boolean): SwipeAction = when (action) {
    SwipeAction.ARCHIVE -> if (inArchive || role == FolderRole.ARCHIVE || role == FolderRole.DRAFTS) SwipeAction.NONE else action
    SwipeAction.SNOOZE -> if (role == FolderRole.DRAFTS || role == FolderRole.TRASH || role == FolderRole.SPAM) SwipeAction.NONE else action
    else -> action
}

/**
 * Eine Zeile, die sich zur Seite ziehen lässt. Erst nach 30 % der Breite tut sie etwas,
 * Schwung allein löst nichts aus. Wer vor allem nach oben oder unten wischt, rollt die Liste.
 *
 * @param leaves Ob die Zeile danach aus der Liste verschwindet. Dann gleitet sie hinaus.
 */
@Composable
fun SwipeRow(left: SwipeAction, right: SwipeAction, seen: Boolean, role: String?, onSwipe: (SwipeAction) -> Unit, modifier: Modifier = Modifier, leaves: (SwipeAction) -> Boolean, content: @Composable () -> Unit) {
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    var width by remember { mutableIntStateOf(0) }
    val offset = remember { Animatable(0f) }
    var finger by remember { mutableFloatStateOf(0f) }
    var armed by remember { mutableStateOf(false) }
    var motion by remember { mutableStateOf<Job?>(null) }
    val act by rememberUpdatedState(onSwipe)
    val leaving by rememberUpdatedState(leaves)
    val toLeft by rememberUpdatedState(left)
    val toRight by rememberUpdatedState(right)
    Box(
        modifier.onSizeChanged { width = it.width }.pointerInput(Unit) {
            val give = 24.dp.toPx()
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val first = awaitSideways(down.id, viewConfiguration.touchSlop) ?: return@awaitEachGesture
                motion?.cancel()
                // Der Weg bis zur Erkennung zählt nicht mit, sonst springt die Zeile.
                finger = offset.value
                armed = false

                fun follow(change: PointerInputChange) {
                    finger += change.positionChangeIgnoreConsumed().x
                    change.consume()
                    val action = if (finger < 0) toLeft else toRight
                    val shown = if (action == SwipeAction.NONE) sign(finger) * minOf(abs(finger) * .3f, give) else finger
                    val over = action != SwipeAction.NONE && abs(finger) >= width * THRESHOLD
                    if (over && !armed) haptic.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
                    armed = over
                    motion = scope.launch { offset.snapTo(shown) }
                }
                follow(first)
                var lifted = !first.pressed
                while (!lifted) {
                    val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                    // Bricht Android die Geste ab (Drehen, Zurück-Geste, Anruf), kommt das Loslassen schon verbraucht an.
                    if (!change.pressed && change.isConsumed) break
                    follow(change)
                    lifted = !change.pressed
                }
                val action = if (finger < 0) toLeft else toRight
                val fires = armed && lifted
                motion = scope.launch {
                    if (fires && leaving(action)) offset.animateTo(sign(finger) * width, tween(OUT_MS)) else offset.animateTo(0f, tween(BACK_MS))
                    armed = false
                }
                if (fires) act(action)
            }
        },
    ) {
        val action = if (offset.value < 0) left else right
        val look = swipeLook(action, seen, role)
        if (offset.value != 0f && look != null) {
            Box(Modifier.matchParentSize().background(if (armed) look.strongGround else look.ground)) {
                // Das Symbol steht immer außen an dem Rand, der frei wird.
                val fromRight = offset.value < 0
                Row(
                    Modifier.align(if (fromRight) Alignment.CenterEnd else Alignment.CenterStart).padding(horizontal = 24.dp).clearAndSetSemantics {},
                    horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    val ink = if (armed) look.strongInk else look.ink
                    val icon = @Composable { Icon(painterResource(look.icon), contentDescription = null, Modifier.size(24.dp).scale(if (armed) 1.18f else 1f), tint = ink) }
                    if (!fromRight) icon()
                    Text(look.label, style = MaterialTheme.typography.labelLarge, color = ink, maxLines = 1)
                    if (fromRight) icon()
                }
            }
        }
        Box(Modifier.absoluteOffset { IntOffset(offset.value.roundToInt(), 0) }) { content() }
    }
    // Steht die Zeile danach noch da (Rückfrage, oder nichts zu tun), kommt sie zurück.
    LaunchedEffect(offset.targetValue) {
        if (width > 0 && abs(offset.targetValue) >= width) {
            delay(STUCK_MS)
            offset.animateTo(0f, tween(BACK_MS))
        }
    }
}

/**
 * Die erste Bewegung, die klar zur Seite geht. Null, wenn die Liste rollt oder der Finger weg ist.
 * Ruckelt das Bild, kommt der ganze Weg erst mit dem Loslassen an. Das hat dann schon das
 * Antippen für sich verbraucht, gilt aber trotzdem als Wischen.
 */
private suspend fun AwaitPointerEventScope.awaitSideways(id: PointerId, slop: Float): PointerInputChange? {
    var x = 0f
    var y = 0f
    while (true) {
        val change = awaitPointerEvent().changes.firstOrNull { it.id == id } ?: return null
        if (change.pressed && change.isConsumed) return null
        x += change.positionChangeIgnoreConsumed().x
        y += change.positionChangeIgnoreConsumed().y
        if (abs(x) > slop && abs(x) > abs(y) * SIDEWAYS) return change
        if (!change.pressed || abs(y) > slop) return null
    }
}

private const val THRESHOLD = .3f

/** So viel weiter zur Seite als nach oben oder unten muss der Finger gehen. */
private const val SIDEWAYS = 1.5f
private const val OUT_MS = 150
private const val BACK_MS = 200
private const val STUCK_MS = 1_200L
