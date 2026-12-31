package com.hmelj.app

import android.app.Application
import com.hmelj.app.data.db.HmeljDatabase
import com.hmelj.app.data.mail.MailRepository

open class HmeljApplication : Application() {
    /** Alles, was die ganze App teilt. Entsteht erst beim ersten Zugriff. */
    val database by lazy { HmeljDatabase.open(this) }
    val mails by lazy { MailRepository(database) }
}
