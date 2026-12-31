package com.hmelj.app.data.mail

import com.hmelj.app.data.net.ServerSettings

/** Von welchen Rechnern im Netz eine Mail Bilder laden darf. Dieselbe Regel wie `readMessage` im Server. */
data class ImagePermission(val all: Boolean, val domains: List<String> = emptyList()) {
    fun allows(host: String): Boolean = all || host.lowercase().trimEnd('.').let { name -> domains.any { within(name, it) } }

    companion object {
        val NONE = ImagePermission(all = false)
        val ALL = ImagePermission(all = true)

        /** Ohne Einstellungen vom Server lädt nichts. */
        fun of(settings: ServerSettings?, senderAddress: String): ImagePermission = when (settings?.externalImages) {
            "always" -> ALL
            "trusted" -> {
                val domains = settings.trustedDomains.mapNotNull(::cleanDomain).distinct()
                val sender = domainOf(senderAddress)
                if (sender.isNotEmpty() && domains.any { within(sender, it) }) ALL else ImagePermission(all = false, domains)
            }
            else -> NONE
        }

        fun domainOf(address: String) = address.substringAfterLast('@', "").trim().lowercase()

        /** Nutzer tragen auch ganze Adressen und `*.example.org` ein. Null: Damit lässt sich nichts anfangen. */
        fun cleanDomain(entry: String): String? = entry.trim().lowercase()
            .replace(SCHEME, "").substringBefore('/').substringBefore('?').substringBefore('#').substringAfterLast('@')
            .replace(PORT, "").replace(LEADING, "").trimEnd('.')
            // Der Name landet in der Regel im Kopf des Dokuments, dort dürfen keine Sonderzeichen hinein.
            .takeIf { DOMAIN.matches(it) }

        private fun within(host: String, domain: String) = host == domain || host.endsWith(".$domain")

        private val SCHEME = Regex("^[a-z][a-z0-9+.-]*://")
        private val PORT = Regex(":\\d+$")
        private val LEADING = Regex("^(\\*\\.|\\.)+")
        private val DOMAIN = Regex("[a-z0-9_-]+(\\.[a-z0-9_-]+)*")
    }
}
