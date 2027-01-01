package com.hmelj.app

import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.hmelj.app.data.session.SwipeAction
import com.hmelj.app.ui.list.SwipeRow
import com.hmelj.app.ui.theme.HmeljTheme
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class SwipeRowTest {
    private val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
    private val page: View get() = activity.window.decorView
    private val done = ArrayList<SwipeAction>()

    @Before
    fun setUp() {
        activity.setContent {
            HmeljTheme {
                SwipeRow(SwipeAction.DELETE, SwipeAction.ARCHIVE, seen = true, role = null, onSwipe = { done += it }, leaves = { true }) {
                    Box(Modifier.fillMaxWidth().height(100.dp).clickable {})
                }
            }
        }
        settle()
    }

    private fun settle() {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(300))
        page.measure(View.MeasureSpec.makeMeasureSpec(WIDTH, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY))
        page.layout(0, 0, WIDTH, 800)
    }

    /** Was von einer Geste ankommt: erst der Finger unten, zuletzt oben. */
    private fun gesture(vararg points: Pair<Float, Float>, end: Int = MotionEvent.ACTION_UP) {
        val start = SystemClock.uptimeMillis()
        points.forEachIndexed { i, (x, y) ->
            val action = if (i == 0) MotionEvent.ACTION_DOWN else if (i == points.lastIndex) end else MotionEvent.ACTION_MOVE
            val event = MotionEvent.obtain(start, start + i * 16L, action, x, y, 0)
            page.dispatchTouchEvent(event)
            event.recycle()
        }
        settle()
    }

    @Test
    fun `Ein Wischen wirkt auch, wenn bei langsamen Bildern nur Anfang und Ende ankommen`() {
        gesture(WIDTH * .9f to 50f, WIDTH * .2f to 50f)
        assertEquals(listOf(SwipeAction.DELETE), done)
    }

    @Test
    fun `Was erst das Loslassen an Weg mitbringt, zählt mit`() {
        gesture(WIDTH * .2f to 50f, WIDTH * .3f to 50f, WIDTH * .9f to 50f)
        assertEquals(listOf(SwipeAction.ARCHIVE), done)
    }

    @Test
    fun `Zu kurz, nach unten, angetippt oder abgebrochen löst nichts aus`() {
        gesture(WIDTH * .9f to 50f, WIDTH * .75f to 50f)
        gesture(WIDTH * .5f to 20f, WIDTH * .45f to 95f)
        gesture(WIDTH * .5f to 50f, WIDTH * .5f to 50f)
        gesture(WIDTH * .9f to 50f, WIDTH * .5f to 50f, WIDTH * .2f to 50f, end = MotionEvent.ACTION_CANCEL)
        assertEquals(emptyList<SwipeAction>(), done)
    }

    private companion object {
        const val WIDTH = 480
    }
}
