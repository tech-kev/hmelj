package com.hmelj.app.ui.editor

import android.graphics.Canvas
import android.graphics.Paint
import android.text.Layout
import android.text.Spannable
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.style.CharacterStyle
import android.text.style.LeadingMarginSpan
import android.text.style.MetricAffectingSpan

// Eigene Klassen statt der von Android: Die Tastatur setzt selbst Unterstreichungen und
// Vorschläge in den Text, die nicht in die Mail gehören.

/** Zeichenformat des Editors. */
sealed interface RichMark

class BoldMark : MetricAffectingSpan(), RichMark {
    override fun updateMeasureState(paint: TextPaint) = apply(paint)
    override fun updateDrawState(paint: TextPaint) = apply(paint)
    private fun apply(paint: TextPaint) {
        paint.fontVariationSettings = "'wght' 700"
    }
}

class ItalicMark : MetricAffectingSpan(), RichMark {
    override fun updateMeasureState(paint: TextPaint) = apply(paint)
    override fun updateDrawState(paint: TextPaint) = apply(paint)
    private fun apply(paint: TextPaint) {
        paint.textSkewX = -0.2f
    }
}

class UnderlineMark : CharacterStyle(), RichMark {
    override fun updateDrawState(paint: TextPaint) {
        paint.isUnderlineText = true
    }
}

class LinkMark(val url: String, private val color: Int) : CharacterStyle(), RichMark {
    override fun updateDrawState(paint: TextPaint) {
        paint.color = color
        paint.isUnderlineText = true
    }
}

/** Absatzformat: Einzug mit Punkt, Zahl oder Linie davor. */
class BlockMark(val block: Block, private val look: Look) : LeadingMarginSpan {
    /** Farben und Maße in Pixeln. */
    class Look(val link: Int, val dim: Int, val line: Int, val density: Float)

    var number = 1

    override fun getLeadingMargin(first: Boolean) = ((if (block == Block.QUOTE) 14 else 28) * look.density).toInt()

    override fun drawLeadingMargin(
        canvas: Canvas, paint: Paint, x: Int, dir: Int, top: Int, baseline: Int, bottom: Int,
        text: CharSequence, start: Int, end: Int, first: Boolean, layout: Layout,
    ) {
        val color = paint.color
        val align = paint.textAlign
        if (block == Block.QUOTE) {
            paint.color = look.line
            canvas.drawRect(x.toFloat(), top.toFloat(), x + 3 * look.density, bottom.toFloat(), paint)
        } else if (first) {
            paint.color = look.dim
            paint.textAlign = Paint.Align.RIGHT
            canvas.drawText(if (block == Block.NUMBER) "$number." else "•", x + 20 * look.density, baseline.toFloat(), paint)
        }
        paint.color = color
        paint.textAlign = align
    }
}

/** Format eines einzelnen Zeichens. */
data class CharFormat(val styles: Set<Inline> = emptySet(), val link: String? = null)

fun Spanned.formatAt(index: Int): CharFormat {
    val marks = getSpans(index, index + 1, RichMark::class.java).filter { getSpanStart(it) <= index && getSpanEnd(it) > index }
    return CharFormat(
        buildSet {
            for (mark in marks) when (mark) {
                is BoldMark -> add(Inline.BOLD)
                is ItalicMark -> add(Inline.ITALIC)
                is UnderlineMark -> add(Inline.UNDERLINE)
                is LinkMark -> Unit
            }
        },
        marks.firstNotNullOfOrNull { (it as? LinkMark)?.url },
    )
}

/** Setzt das Format eines Bereichs neu. Was außerhalb liegt, bleibt, wie es war. */
fun Spannable.setFormat(start: Int, end: Int, look: BlockMark.Look, formatOf: (Int) -> CharFormat) {
    if (start >= end) return
    val formats = (start until end).map(formatOf)
    for (mark in getSpans(start, end, RichMark::class.java)) {
        val from = getSpanStart(mark)
        val to = getSpanEnd(mark)
        removeSpan(mark)
        if (from < start) mark(mark, from, start)
        if (to > end) mark(copyOf(mark, look), end, to)
    }
    var i = 0
    while (i < formats.size) {
        var j = i + 1
        while (j < formats.size && formats[j] == formats[i]) j++
        for (style in formats[i].styles) {
            mark(
                when (style) {
                    Inline.BOLD -> BoldMark()
                    Inline.ITALIC -> ItalicMark()
                    Inline.UNDERLINE -> UnderlineMark()
                },
                start + i, start + j,
            )
        }
        formats[i].link?.let { mark(LinkMark(it, look.link), start + i, start + j) }
        i = j
    }
}

private fun copyOf(mark: RichMark, look: BlockMark.Look): RichMark = when (mark) {
    is BoldMark -> BoldMark()
    is ItalicMark -> ItalicMark()
    is UnderlineMark -> UnderlineMark()
    is LinkMark -> LinkMark(mark.url, look.link)
}

// Nie nach außen wachsen: Was ein neues Zeichen bekommt, entscheidet allein der Editor.
private fun Spannable.mark(mark: RichMark, start: Int, end: Int) = setSpan(mark, start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)

fun RichText.toSpannable(look: BlockMark.Look): SpannableStringBuilder {
    val out = SpannableStringBuilder()
    paragraphs.forEachIndexed { i, paragraph ->
        if (i > 0) out.append('\n')
        for (run in paragraph.runs) {
            val start = out.length
            out.append(run.text)
            out.setFormat(start, out.length, look) { CharFormat(run.styles, run.link) }
        }
    }
    return out
}

/** Der Inhalt als Modell. [blocks] nennt das Format jedes Absatzes. */
fun Spanned.toRichText(blocks: List<Block>): RichText {
    var start = 0
    return RichText(
        toString().split('\n').mapIndexed { i, line ->
            val runs = mutableListOf<Run>()
            for (j in line.indices) {
                val format = formatAt(start + j)
                val last = runs.lastOrNull()
                if (last != null && last.styles == format.styles && last.link == format.link) {
                    runs[runs.lastIndex] = last.copy(text = last.text + line[j])
                } else {
                    runs += Run(line[j].toString(), format.styles, format.link)
                }
            }
            start += line.length + 1
            Paragraph(blocks.getOrElse(i) { Block.TEXT }, runs)
        },
    )
}
