package com.hmelj.app.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.hmelj.app.HmeljApplication
import com.hmelj.app.ui.mail.NEEDS_CONNECTION

/**
 * Seiten der Weboberfläche, die es in der App nicht gibt. Die Adresse steht hinter dem `#` und
 * erreicht deshalb weder den Server noch sein Protokoll. Aufbau und Namen: `public/js/viewUrl.js`,
 * `settings.js` und `analytics.js`; `BrowserPageTest` vergleicht beides.
 */
enum class BrowserPage(private val view: String) {
    START(""),
    ACCOUNTS("INBOX?settings=accounts"),
    FILTERS("INBOX?settings=filters"),
    IDENTITIES("INBOX?settings=identities"),
    TEMPLATES("INBOX?settings=templates"),
    FOLDERS("INBOX?settings=folders"),

    QUIET_HOURS("INBOX?settings=scheduler"),
    CONTACTS("INBOX?settings=contacts"),
    SECURITY("INBOX?settings=security"),
    ADMIN("INBOX?settings=admin"),
    CALENDAR("~calendar"),
    ATTACHMENTS("~attachments"),
    TODAY("~today"),
    ANALYTICS("INBOX?analytics=overview"),
    NEWSLETTERS("INBOX?analytics=subs"),
    ;

    /** [server] endet auf `/`. */
    fun address(server: String): String = if (view.isEmpty()) server else "$server#/all/$view"

    fun intent(server: String): Intent = Intent(Intent.ACTION_VIEW, Uri.parse(address(server))).addCategory(Intent.CATEGORY_BROWSABLE)
}

/** Öffnet hmelj im Browser des Handys, gleich auf der passenden Seite. */
fun openServer(context: Context, app: HmeljApplication, page: BrowserPage) {
    val server = app.sessions.session.value?.server ?: return
    if (app.link.offlineSince.value != null) return app.messages.say(NEEDS_CONNECTION)
    try {
        context.startActivity(page.intent(server))
    } catch (_: ActivityNotFoundException) {
        app.messages.say("Auf dem Handy ist kein Browser")
    }
}
