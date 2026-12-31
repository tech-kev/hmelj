package com.hmelj.app.ui.mail

import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.mail.KnownContact
import com.hmelj.app.data.mail.KnownIdentity
import com.hmelj.app.data.mail.People
import com.hmelj.app.data.mail.TrustedSenders
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.sync.MailSync
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer

/** Kontakte, eigene Adressen und vertraute Absender, so wie der Abgleich sie zuletzt geholt hat. */
fun knownPeople(app: HmeljApplication): Flow<People> {
    val accounts = app.database.accounts()
    fun <T> document(key: String, type: KSerializer<T>, none: T) =
        accounts.observeDocument(key).distinctUntilChanged().map { json -> json?.let { runCatching { ServerJson.decodeFromString(type, it) }.getOrNull() } ?: none }
    return combine(
        accounts.observeAll().map { list -> list.map { it.address } }.distinctUntilChanged(),
        document(MailSync.CONTACTS, ListSerializer(KnownContact.serializer()), emptyList()),
        document(MailSync.TRUSTED_SENDERS, TrustedSenders.serializer(), TrustedSenders()),
        document(MailSync.IDENTITIES, ListSerializer(KnownIdentity.serializer()), emptyList()),
        People::of,
    ).flowOn(Dispatchers.Default)
}
