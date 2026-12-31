package com.hmelj.app.ui.editor

import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.text.Editable
import android.text.InputType
import android.text.Spanned
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.widget.EditText

/**
 * Texteditor für Mails auf Androids eigenem Textfeld. Auswahl, Wortvorschläge, Diktat und
 * Rechtschreibprüfung kommen damit von Android selbst.
 *
 * Tastaturen ersetzen beim Tippen oft das ganze Wort statt ein Zeichen anzuhängen. Androids
 * Formatspannen raten dann, was fett bleibt. Deshalb merkt sich der Editor vor jeder Änderung
 * das Format der betroffenen Zeichen und legt es danach selbst wieder an.
 */
@SuppressLint("AppCompatCustomView", "ViewConstructor")
class RichEditText(context: Context, private val look: BlockMark.Look) : EditText(context) {

    /** Was für Eingaben an der Schreibmarke gilt, dazu das Format des Absatzes. */
    data class Active(val styles: Set<Inline>, val link: String?, val block: Block)

    var onActiveChange: (Active) -> Unit = {}
    var onContentChange: () -> Unit = {}

    /** Ein Eintrag je Absatz. */
    private var blocks = mutableListOf(Block.TEXT)

    /** Format des nächsten getippten Zeichens. */
    private var typing = CharFormat()
    private var ready = false
    private var ownChange = false
    private var changing = false

    init {
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or
            InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
        // Der Text einer Mail soll nicht in das Wörterbuch eines anderen Kontos gelangen: bleibt Sache der Tastatur.
        setBackgroundColor(Color.TRANSPARENT)
        setPadding(0, 0, 0, 0)
        isSaveEnabled = false
        addTextChangedListener(Watcher())
        ready = true
    }

    var content: RichText
        get() = text.toRichText(blocks)
        set(value) {
            ownChange = true
            blocks = value.paragraphs.mapTo(mutableListOf()) { it.block }
            setText(value.toSpannable(look), BufferType.EDITABLE)
            ownChange = false
            applyBlocks()
            setSelection(0)
            caretMoved()
        }

    fun toggle(style: Inline) {
        val from = selectionStart
        val to = selectionEnd
        if (from == to) {
            typing = typing.copy(styles = if (style in typing.styles) typing.styles - style else typing.styles + style)
        } else {
            val all = (from until to).filter { text[it] != '\n' }.all { style in text.formatAt(it).styles }
            text.setFormat(from, to, look) { i ->
                val format = text.formatAt(i)
                format.copy(styles = if (all) format.styles - style else format.styles + style)
            }
            typing = text.formatAt(to - 1)
            changed()
        }
        report()
    }

    /** Alle Absätze der Auswahl umstellen, beim zweiten Mal zurück zu gewöhnlichem Text. */
    fun toggle(block: Block) {
        val lines = paragraphAt(selectionStart)..paragraphAt(selectionEnd)
        val target = if (lines.all { blocks[it] == block }) Block.TEXT else block
        for (line in lines) blocks[line] = target
        applyBlocks()
        changed()
        report()
    }

    /** Verlinkt die Auswahl oder den Link an der Schreibmarke. Ohne beides wird [url] selbst eingesetzt. */
    fun setLink(url: String?) {
        var from = selectionStart
        var to = selectionEnd
        if (from == to) {
            val around = text.getSpans(from, to, LinkMark::class.java).firstOrNull()
            if (around != null) {
                from = text.getSpanStart(around)
                to = text.getSpanEnd(around)
            } else {
                if (url == null) return
                text.insert(from, url)
                to = from + url.length
            }
        }
        text.setFormat(from, to, look) { text.formatAt(it).copy(link = url) }
        setSelection(to)
        typing = typing.copy(link = null)
        changed()
        report()
    }

    override fun onSelectionChanged(start: Int, end: Int) {
        super.onSelectionChanged(start, end)
        // Der Konstruktor von Android ruft das schon auf, bevor es die Felder hier gibt.
        if (ready && !changing) caretMoved()
    }

    private fun caretMoved() {
        // Weiter wie das Zeichen davor, am Absatzanfang wie das danach.
        val at = selectionStart.coerceAtLeast(0)
        val text = text
        typing = when {
            at > 0 && text[at - 1] != '\n' -> text.formatAt(at - 1).let { before ->
                // Ein Link endet mit seinem letzten Zeichen, es sei denn, die Marke steht mittendrin.
                if (before.link != null && (at >= text.length || text.formatAt(at).link != before.link)) before.copy(link = null) else before
            }
            at < text.length && text[at] != '\n' -> text.formatAt(at).copy(link = null)
            else -> CharFormat()
        }
        report()
    }

    private fun report() = onActiveChange(Active(typing.styles, typing.link, blocks[paragraphAt(selectionStart.coerceAtLeast(0))]))

    private fun changed() {
        invalidate()
        onContentChange()
    }

    private fun paragraphAt(index: Int) = text.subSequence(0, index).count { it == '\n' }.coerceAtMost(blocks.lastIndex)

    /** Gleicht die Absatzspannen an [blocks] an und zählt die Nummern durch. */
    private fun applyBlocks() {
        val text = text
        val old = text.getSpans(0, text.length, BlockMark::class.java).associateByTo(HashMap()) { text.getSpanStart(it) to text.getSpanEnd(it) }
        var start = 0
        var number = 0
        for (block in blocks) {
            val lineEnd = text.indexOf('\n', start).let { if (it < 0) text.length else it }
            val end = if (lineEnd < text.length) lineEnd + 1 else lineEnd
            number = if (block == Block.NUMBER) number + 1 else 0
            if (block != Block.TEXT) {
                val kept = old[start to end]?.takeIf { it.block == block }
                if (kept != null) old.remove(start to end)
                val mark = kept ?: BlockMark(block, look).also { text.setSpan(it, start, end, Spanned.SPAN_INCLUSIVE_INCLUSIVE) }
                mark.number = number
            }
            start = lineEnd + 1
        }
        old.values.forEach(text::removeSpan)
    }

    /** Löschen am Anfang eines Listenpunkts nimmt erst das Format weg. */
    private fun clearBlockAtCaret(): Boolean {
        val at = selectionStart
        if (at != selectionEnd || (at > 0 && text[at - 1] != '\n')) return false
        val line = paragraphAt(at)
        if (blocks[line] == Block.TEXT) return false
        blocks[line] = Block.TEXT
        applyBlocks()
        changed()
        report()
        return true
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean =
        (keyCode == KeyEvent.KEYCODE_DEL && clearBlockAtCaret()) || super.onKeyDown(keyCode, event)

    override fun onCreateInputConnection(info: EditorInfo): InputConnection? {
        val connection = super.onCreateInputConnection(info) ?: return null
        return object : InputConnectionWrapper(connection, false) {
            override fun deleteSurroundingText(before: Int, after: Int) =
                (before == 1 && after == 0 && clearBlockAtCaret()) || super.deleteSurroundingText(before, after)

            override fun deleteSurroundingTextInCodePoints(before: Int, after: Int) =
                (before == 1 && after == 0 && clearBlockAtCaret()) || super.deleteSurroundingTextInCodePoints(before, after)
        }
    }

    /** Fremde Formatierung beim Einfügen auf das zurechtstutzen, was der Editor kann. */
    override fun onTextContextMenuItem(id: Int): Boolean {
        if (id != android.R.id.paste) return super.onTextContextMenuItem(id)
        val clip = context.getSystemService(ClipboardManager::class.java).primaryClip
        val html = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.htmlText ?: return super.onTextContextMenuItem(android.R.id.pasteAsPlainText)
        paste(RichHtml.read(html))
        return true
    }

    fun paste(pasted: RichText) {
        val from = selectionStart
        val first = paragraphAt(from)
        val spanned = pasted.toSpannable(look)
        // Als Text einsetzen und das Format danach anlegen, sonst gälte das der Schreibmarke.
        text.replace(from, selectionEnd, spanned.toString())
        text.setFormat(from, from + spanned.length, look) { spanned.formatAt(it - from) }
        pasted.paragraphs.forEachIndexed { i, paragraph ->
            // Die erste Zeile landet in einem vorhandenen Absatz und behält dessen Format.
            if (paragraph.block != Block.TEXT && (i > 0 || blocks[first] == Block.TEXT && from == lineStart(from))) blocks[first + i] = paragraph.block
        }
        applyBlocks()
        caretMoved()
        changed()
    }

    private fun lineStart(at: Int) = text.lastIndexOf('\n', at - 1) + 1

    private inner class Watcher : TextWatcher {
        private var oldText = ""
        private var oldFormats = emptyList<CharFormat>()
        private var oldBlocks = emptyList<Block>()
        private var firstLine = 0
        private var lineWasEmpty = false
        private var newStart = 0
        private var newEnd = 0

        override fun beforeTextChanged(s: CharSequence, start: Int, count: Int, after: Int) {
            if (ownChange) return
            changing = true
            oldText = s.substring(start, start + count)
            oldFormats = (start until start + count).map((s as Spanned)::formatAt)
            oldBlocks = blocks.toList()
            firstLine = paragraphAt(start)
            lineWasEmpty = (start == 0 || s[start - 1] == '\n') && (start + count == s.length || s[start + count] == '\n')
        }

        override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) {
            newStart = start
            newEnd = start + count
        }

        override fun afterTextChanged(s: Editable) {
            if (ownChange) return
            val inserted = s.substring(newStart, newEnd)
            // Was vorn und hinten gleich blieb, hat die Tastatur nur noch einmal geschickt.
            val head = inserted.commonPrefixWith(oldText).length
            val tail = inserted.substring(head).commonSuffixWith(oldText.substring(head)).length
            // Ein ersetztes Wort (Korrektur) behält sein Format, neu Getipptes bekommt das der Schreibmarke.
            val replaced = oldFormats.getOrNull(head)?.takeIf { oldText.length - tail > head }
            s.setFormat(newStart, newEnd, look) { i ->
                val at = i - newStart
                when {
                    at < head -> oldFormats[at]
                    at >= inserted.length - tail -> oldFormats[oldText.length - (inserted.length - at)]
                    else -> replaced ?: typing
                }
            }

            val touched = inserted.count { it == '\n' }
            val removed = oldText.count { it == '\n' }
            blocks = (
                oldBlocks.take(firstLine) + List(touched + 1) { oldBlocks[firstLine] } + oldBlocks.drop(firstLine + removed + 1)
                ).toMutableList()

            // Eingabe in einem leeren Listenpunkt beendet die Liste, statt noch einen anzulegen.
            if (inserted == "\n" && oldText.isEmpty() && lineWasEmpty && oldBlocks[firstLine] != Block.TEXT) {
                ownChange = true
                s.delete(newStart, newEnd)
                ownChange = false
                blocks.removeAt(firstLine + 1)
                blocks[firstLine] = Block.TEXT
            }
            applyBlocks()
            changing = false
            // Nach dem Löschen gilt das Format der neuen Umgebung, nach dem Tippen das bisherige.
            if (inserted.length < oldText.length && tail == 0 && head == inserted.length) caretMoved() else report()
            onContentChange()
        }
    }
}
