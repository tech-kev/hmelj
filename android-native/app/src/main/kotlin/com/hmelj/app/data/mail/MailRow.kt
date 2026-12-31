package com.hmelj.app.data.mail

import androidx.compose.runtime.Immutable

/** Eine Zeile der Mailliste, mehr liest die Liste nicht. */
@Immutable
data class MailRow(
    val id: Long,
    val accountId: String,
    val fromName: String,
    val fromAddress: String,
    val subject: String,
    val preview: String,
    val date: Long,
    val seen: Boolean,
    val flagged: Boolean,
    val draft: Boolean,
    val attachmentCount: Int,
    /** JSON-Liste aus name und address. */
    val recipients: String,
    val threadCount: Int,
    val returnedAt: Long? = null,
) {
    val sender: String get() = fromName.ifBlank { fromAddress }
}
