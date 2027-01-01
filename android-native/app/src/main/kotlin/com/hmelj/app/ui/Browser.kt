package com.hmelj.app.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.hmelj.app.HmeljApplication
import com.hmelj.app.ui.mail.NEEDS_CONNECTION

/** Öffnet hmelj im Browser, auf Wunsch gleich auf einer Seite davon. */
fun openServer(context: Context, app: HmeljApplication, view: String? = null) {
    val server = app.sessions.session.value?.server ?: return
    if (app.link.offlineSince.value != null) return app.messages.say(NEEDS_CONNECTION)
    val address = Uri.parse(server).let { if (view == null) it else it.buildUpon().appendQueryParameter("view", view).build() }
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, address).addCategory(Intent.CATEGORY_BROWSABLE))
    } catch (_: ActivityNotFoundException) {
        app.messages.say("Auf dem Handy ist kein Browser")
    }
}
