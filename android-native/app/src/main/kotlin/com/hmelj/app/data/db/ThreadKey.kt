package com.hmelj.app.data.db

/**
 * Die Unterhaltung als Zahl. Der Server nennt sie als langen Text, der je Mail in zwei
 * Indizes stünde. 64 Bit reichen: Bei einer Million Unterhaltungen liegt die Aussicht auf
 * eine Verwechslung unter eins zu zehn Millionen.
 */
fun threadKeyOf(accountId: String, threadId: String): Long {
    // FNV-1a mit anschließendem Durchmischen (Endstufe von MurmurHash3).
    var hash = -0x340d631b7bdddcdbL
    for (c in accountId) hash = (hash xor c.code.toLong()) * 0x100000001b3L
    hash = (hash xor 0xff) * 0x100000001b3L
    for (c in threadId) hash = (hash xor c.code.toLong()) * 0x100000001b3L
    hash = (hash xor (hash ushr 33)) * -0xae502812aa7333L
    hash = (hash xor (hash ushr 33)) * -0x3b314601e57a13adL
    return hash xor (hash ushr 33)
}
