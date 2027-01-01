package com.hmelj.app.data.compose

/** Von wem eine Mail kommt. [fromAddress] nur, wenn die Identität jede Adresse ihrer Domain benutzen darf. */
data class Sender(val identity: WireIdentity, val fromAddress: String? = null)

/** Welche Identität zu einer Mail passt, wie public/js/fromAddress.js. */
object Identities {
    /** @param kinds Art jedes Kontos. Exchange und Microsoft erlauben keine fremden Absender. */
    fun pick(all: List<WireIdentity>, accountId: String?, addresses: List<String>, kinds: Map<String, String> = emptyMap()): Sender? {
        val mine = all.filter { it.accountId == accountId }
        val wanted = addresses.map { it.trim() }.filter { it.isNotEmpty() }
        for (address in wanted) mine.firstOrNull { it.email.trim().equals(address, ignoreCase = true) }?.let { return Sender(it) }
        for (address in wanted) mine.firstOrNull { allows(it, address, kinds) }?.let { return Sender(it, address) }
        return usual(all, accountId)?.let(::Sender)
    }

    /** Die Identität, mit der ein Konto gewöhnlich schreibt. */
    fun usual(all: List<WireIdentity>, accountId: String?): WireIdentity? {
        val mine = all.filter { it.accountId == accountId }
        return mine.firstOrNull { it.default } ?: mine.firstOrNull { it.id == accountId } ?: mine.firstOrNull() ?: all.firstOrNull { it.default } ?: all.firstOrNull()
    }

    fun domainOf(identity: WireIdentity): String? = identity.catchAllDomain?.trim()?.trimStart('@')?.lowercase()?.ifEmpty { null }

    fun catchAll(identity: WireIdentity, kinds: Map<String, String>) = domainOf(identity) != null && kinds[identity.accountId] !in NO_ALIAS

    fun allows(identity: WireIdentity, address: String, kinds: Map<String, String>): Boolean =
        catchAll(identity, kinds) && address.substringAfterLast('@').equals(domainOf(identity), ignoreCase = true) && validLocal(address.substringBeforeLast('@', ""))

    /** Was vor dem @ stehen darf, wenn der Nutzer es selbst wählt. */
    fun validLocal(local: String) = LOCAL.matches(local) && ".." !in local

    private val NO_ALIAS = setOf("ews", "graph")
    private val LOCAL = Regex("[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9_%+-])?")
}

/** Setzt die Signatur in denselben Kasten wie das Web. */
object Signatures {
    fun choose(identity: WireIdentity, id: String? = null): WireSignature? =
        identity.signatures.firstOrNull { it.id == (id ?: identity.defaultSignatureId) } ?: identity.signatures.firstOrNull()

    /** Gehört in diese Mail von selbst eine Signatur? */
    fun wanted(identity: WireIdentity, mode: String): Boolean = when (identity.signatureOn) {
        "never" -> false
        "new" -> mode == "new"
        else -> true
    }

    fun html(identity: WireIdentity, signature: WireSignature?): String? {
        val own = signature?.html?.takeIf { it.isNotBlank() } ?: return null
        val html = if (TAG.containsMatchIn(own)) QuoteHtml.clean(own) else escapeHtml(own).replace("\r", "").replace("\n", "<br>")
        val line = if (identity.signatureDelimiter && !own.replace(TAG, "").trimStart().startsWith("--")) "-- <br>" else ""
        return "<div class=\"signature-wrap\"><br><br><div class=\"signature\">$line$html</div></div>"
    }

    private val TAG = Regex("<[a-zA-Z/!][^>]*>")
}

internal fun escapeHtml(text: String) = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
