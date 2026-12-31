package com.hmelj.app

import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.hmelj.app.beispiel.EditorProbeActivity
import com.hmelj.app.ui.editor.Block
import com.hmelj.app.ui.editor.Inline
import com.hmelj.app.ui.editor.RichEditText
import com.hmelj.app.ui.editor.RichHtml
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Spricht mit dem Editor so, wie es Tastaturen mit Wortvorschlägen tun. */
@RunWith(AndroidJUnit4::class)
class EditorInputTest {
    private lateinit var scenario: ActivityScenario<EditorProbeActivity>

    @Before
    fun open() {
        scenario = ActivityScenario.launch(EditorProbeActivity::class.java)
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
    }

    @After
    fun close() = scenario.close()

    /** Startet mit [html], die Schreibmarke steht bei `|`. Liefert das HTML danach. */
    private fun edit(html: String, block: Session.() -> Unit): String {
        var out = ""
        scenario.onActivity { activity ->
            val editor = activity.editor
            editor.requestFocus()
            editor.content = RichHtml.read(html)
            val caret = editor.text.indexOf("|")
            editor.text.delete(caret, caret + 1)
            editor.setSelection(caret)
            Session(editor, checkNotNull(editor.onCreateInputConnection(EditorInfo()))).block()
            out = RichHtml.write(editor.content)
        }
        return out
    }

    private class Session(val editor: RichEditText, val input: InputConnection) {
        /** Wort für Wort: Jeder Buchstabe ersetzt das ganze angefangene Wort. */
        fun type(word: String) {
            for (i in 1..word.length) input.setComposingText(word.take(i), 1)
        }

        fun accept(word: String) {
            input.commitText(word, 1)
        }

        fun enter() = accept("\n")
        fun backspace() = input.deleteSurroundingText(1, 0)
    }

    @Test
    fun wortvorschlagErsetztGetipptes() {
        assertEquals("<div>Hallo Nora&nbsp;</div>", edit("<div>Hallo |</div>") { type("Nroa"); accept("Nora"); accept(" ") })
    }

    @Test
    fun fettBeimTippenGiltFuerDasGanzeWort() {
        assertEquals("<div>a <b>fett</b> b</div>", edit("<div>a |</div>") {
            editor.toggle(Inline.BOLD); type("fett"); accept("fett"); editor.toggle(Inline.BOLD); accept(" "); type("b"); accept("b")
        })
    }

    @Test
    fun formatwechselMittenImWortBleibt() {
        // Die Tastatur schickt nach dem Umschalten weiter das ganze Wort.
        assertEquals("<div>ab<b>cd</b></div>", edit("<div>|</div>") {
            type("ab"); editor.toggle(Inline.BOLD); input.setComposingText("abc", 1); input.setComposingText("abcd", 1); accept("abcd")
        })
    }

    @Test
    fun wortUeberFormatgrenzeAufnehmenUndVerlaengern() {
        // Marke ans Wortende setzen: Die Tastatur nimmt das ganze Wort wieder auf.
        assertEquals("<div>halb<b>fettes</b></div>", edit("<div>halb<b>fett|</b></div>") {
            input.setComposingRegion(0, 8); input.setComposingText("halbfette", 1); accept("halbfettes")
        })
    }

    @Test
    fun loeschenUeberFormatgrenze() {
        assertEquals("<div>hax</div>", edit("<div>ha<b>b|</b></div>") { backspace(); accept("x") })
        assertEquals("<div>hax</div>", edit("<div>halb<b>fett|</b></div>") { input.setComposingRegion(0, 8); input.setComposingText("ha", 1); accept("hax") })
        assertEquals("<div><b>a</b>d</div>", edit("<div><b>ab</b>c|d</div>") { backspace(); backspace() })
    }

    @Test
    fun korrekturBehaeltFormat() {
        assertEquals("<div><b>schöne</b> Grüße</div>", edit("<div><b>schone</b> Grüße|</div>") {
            input.setComposingRegion(0, 6); accept("schöne")
        })
    }

    @Test
    fun emojiIstEinZeichen() {
        assertEquals("<div>a</div>", edit("<div>a👋|</div>") { input.deleteSurroundingTextInCodePoints(1, 0) })
        assertEquals("<div><b>👋</b></div>", edit("<div>|</div>") { editor.toggle(Inline.BOLD); accept("👋") })
    }

    @Test
    fun listeFortsetzenUndBeenden() {
        assertEquals("<ul><li>eins</li><li>zwei</li></ul><div>danach</div>", edit("<div>eins|</div>") {
            editor.toggle(Block.BULLET); enter(); type("zwei"); accept("zwei"); enter(); enter(); accept("danach")
        })
    }

    @Test
    fun loeschenAmListenanfangNimmtErstDasFormat() {
        assertEquals("<ul><li>a</li></ul><div>b</div>", edit("<ul><li>a</li><li>|b</li></ul>") { backspace() })
        assertEquals("<ul><li>ab</li></ul>", edit("<ul><li>a</li><li>|b</li></ul>") { backspace(); backspace() })
        assertEquals("<div>b</div>", edit("<ol><li>|b</li></ol>") {
            // Was sendKeyEvent der Tastatur auslöst, nur ohne den Umweg über die Warteschlange des Fensters.
            editor.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL)); editor.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL))
        })
    }

    @Test
    fun auswahlUeberMehrereAbsaetzeErsetzen() {
        assertEquals("<div>aXd</div><ul><li>e</li></ul>", edit("<div>a|b</div><ul><li>c</li><li>cd</li><li>e</li></ul>") {
            editor.setSelection(1, editor.text.indexOf("d")); accept("X")
        })
    }

    @Test
    fun auswahlFormatierenUndZuruecknehmen() {
        assertEquals("<div>a<i>b</i><b><i>c</i></b>d</div>", edit("<div>|abcd</div>") {
            editor.setSelection(1, 3); editor.toggle(Inline.ITALIC)
            editor.setSelection(2, 4); editor.toggle(Inline.BOLD)
            editor.setSelection(3, 4); editor.toggle(Inline.BOLD)
        })
    }

    @Test
    fun linkSetzenUndDahinterWeiterschreiben() {
        assertEquals("<div><a href=\"https://a\">hier</a> weiter</div>", edit("<div>|hier</div>") {
            editor.setSelection(0, 4); editor.setLink("https://a"); accept(" "); type("weiter"); accept("weiter")
        })
        assertEquals("<div><a href=\"https://a\">hiier</a></div>", edit("<div><a href=\"https://a\">hi|er</a></div>") { accept("i") })
    }

    @Test
    fun einfuegenMitFormat() {
        assertEquals("<div>a<b>x</b></div><ul><li>yb</li></ul>", edit("<div>a|b</div>") { editor.paste(RichHtml.read("<b>x</b><ul><li>y</li></ul>")) })
    }

    @Test
    fun rueckgaengigVerliertKeinenText() {
        assertEquals("<div>eins zwei</div>", edit("<div>eins zwei|</div>") {
            accept(" drei"); editor.onTextContextMenuItem(android.R.id.undo)
        })
    }
}
