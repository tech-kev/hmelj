package com.hmelj.app.data.mail

import kotlinx.serialization.Serializable

@Serializable
data class KnownContact(val name: String? = null, val email: String? = null)

@Serializable
data class KnownIdentity(val email: String? = null, val accountId: String? = null, val catchAllDomain: String? = null)

@Serializable
data class TrustedSenders(val senders: List<String> = emptyList())

/** Wen der Nutzer kennt und wer er selbst ist. */
data class People(
    /** Adressen der Konten und Identitäten, kleingeschrieben. */
    val own: Set<String> = emptySet(),
    val ownDomains: Set<String> = emptySet(),
    /** Name (vereinheitlicht) → Adressen aus den Kontakten. */
    val byName: Map<String, List<String>> = emptyMap(),
    val trusted: Set<String> = emptySet(),
) {
    fun isMe(address: String): Boolean = address.trim().lowercase().let { it in own || ImagePermission.domainOf(it) in ownDomains }

    companion object {
        fun of(accounts: List<String>, contacts: List<KnownContact>, trusted: TrustedSenders, identities: List<KnownIdentity>) = People(
            own = (accounts + identities.mapNotNull { it.email }).mapTo(HashSet()) { it.trim().lowercase() } - "",
            ownDomains = identities.mapNotNullTo(HashSet()) { identity -> identity.catchAllDomain?.trim()?.lowercase()?.trimStart('@')?.ifEmpty { null } },
            byName = contacts.filter { !it.name.isNullOrBlank() && !it.email.isNullOrBlank() }
                .groupBy({ normalName(it.name!!) }, { it.email!!.trim().lowercase() }),
            trusted = trusted.senders.mapTo(HashSet()) { it.trim().lowercase() },
        )

        fun normalName(name: String) = name.trim().lowercase().replace(Regex("\\s+"), " ")
    }
}

/** Was die Mailansicht über den Absender sagt, wie im Web (`authBanner` und `authSpoofCheck` in public/js/app.js). */
data class SenderVerdict(
    /** Schild am Namen. */
    val genuine: Boolean = false,
    /** Der Mailserver hält den Absender für gefälscht. */
    val failed: Boolean = false,
    /** Der Name gehört einem Kontakt mit dieser Adresse, nicht der des Absenders. */
    val usualAddress: String? = null,
) {
    companion object {
        private const val SHORTEST_NAME = 4

        fun of(name: String, address: String, auth: SenderAuth?, people: People) = SenderVerdict(
            genuine = auth?.verdict == "pass",
            failed = auth?.verdict == "fail",
            usualAddress = usualAddress(name, address.trim().lowercase(), people),
        )

        private fun usualAddress(name: String, address: String, people: People): String? {
            val normal = People.normalName(name)
            if (normal.length < SHORTEST_NAME || '@' in normal || address.isEmpty() || people.isMe(address) || address in people.trusted) return null
            val known = people.byName[normal] ?: return null
            return if (address in known) null else known.first()
        }
    }
}
