package com.hmelj.app.ui.editor

enum class Inline { BOLD, ITALIC, UNDERLINE }

enum class Block { TEXT, BULLET, NUMBER, QUOTE }

data class Run(val text: String, val styles: Set<Inline> = emptySet(), val link: String? = null)

data class Paragraph(val block: Block = Block.TEXT, val runs: List<Run> = emptyList()) {
    val text: String get() = runs.joinToString("") { it.text }
}

/** Der eigene Text einer Mail mit genau der Formatierung, die der Editor kann. */
data class RichText(val paragraphs: List<Paragraph> = listOf(Paragraph())) {
    val text: String get() = paragraphs.joinToString("\n") { it.text }
}
