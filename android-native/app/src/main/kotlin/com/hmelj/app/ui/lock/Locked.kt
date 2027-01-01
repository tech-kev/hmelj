package com.hmelj.app.ui.lock

import android.app.Activity
import android.hardware.biometrics.BiometricManager.Authenticators
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import android.view.View
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.hmelj.app.R
import com.hmelj.app.data.session.AppLock

/**
 * Zeigt [content] nur entsperrt. Gesperrt gibt es ihn gar nicht, statt ihn zu verdecken: Blätter
 * und Dialoge liegen in eigenen Fenstern über jeder Abdeckung, und TalkBack läse auch darunter
 * weiter. Wo der Nutzer war, bleibt gemerkt.
 */
@Composable
fun Lockable(lock: AppLock, onLocked: () -> Unit = {}, content: @Composable () -> Unit) {
    // Ohne Rücksicht auf den Lebenslauf: Beim Zurückkommen darf kein einziges Bild den Inhalt zeigen.
    val locked by lock.locked.collectAsStateWithLifecycle(minActiveState = Lifecycle.State.CREATED)
    val kept = rememberSaveableStateHolder()
    if (locked) LaunchedEffect(Unit) { onLocked() }
    if (locked) LockScreen(lock) else kept.SaveableStateProvider("app", content)
}

@Composable
private fun LockScreen(lock: AppLock) {
    val colors = MaterialTheme.colorScheme
    val activity = LocalActivity.current
    // MainActivity blendet beim Verlassen alles aus, bis hier feststeht, was stattdessen zu sehen ist.
    DisposableEffect(activity) {
        activity?.findViewById<View>(android.R.id.content)?.visibility = View.VISIBLE
        onDispose { }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { if (lock.asksByItself && activity != null) Unlocking.ask(activity, lock) }
    Column(
        Modifier.fillMaxSize().background(colors.background).safeDrawingPadding().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically), horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Box(Modifier.size(112.dp), contentAlignment = Alignment.Center) { Image(painterResource(R.drawable.ic_launcher_foreground), contentDescription = null, Modifier.requiredSize(190.dp)) }
            Text("hmelj ist gesperrt", Modifier.padding(top = 12.dp).semantics { heading() }, style = MaterialTheme.typography.headlineSmall, color = colors.onSurface, textAlign = TextAlign.Center)
            Text("Neue Mails kommen weiter an.", style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant, textAlign = TextAlign.Center)
        }
        Button(onClick = { activity?.let { Unlocking.ask(it, lock) } }, Modifier.padding(top = 16.dp).fillMaxWidth().heightIn(min = 56.dp), shape = MaterialTheme.shapes.medium) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(painterResource(R.drawable.ic_lock), contentDescription = null, Modifier.size(20.dp))
                Text("Entsperren", style = MaterialTheme.typography.labelLarge)
            }
        }
    }
}

/**
 * Der Systemdialog. Er gehört nicht zu einer Seite: Dreht jemand das Handy, während er
 * offen ist, gilt seine Antwort auch für die neu entstandene.
 */
private object Unlocking {
    private var open: CancellationSignal? = null

    fun ask(activity: Activity, lock: AppLock) {
        // Noch einmal angetippt: Der alte Dialog hängt vielleicht an einer Seite, die es nicht mehr gibt.
        open?.cancel()
        if (!lock.deviceIsSecure()) return lock.unlocked()
        val signal = CancellationSignal().also { open = it }
        BiometricPrompt.Builder(activity)
            .setTitle("hmelj entsperren")
            .setAllowedAuthenticators(Authenticators.BIOMETRIC_WEAK or Authenticators.DEVICE_CREDENTIAL)
            .setConfirmationRequired(false)
            .build()
            .authenticate(
                signal, activity.mainExecutor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        if (open === signal) open = null
                        lock.unlocked()
                    }

                    override fun onAuthenticationError(code: Int, text: CharSequence) {
                        if (open !== signal) return
                        open = null
                        lock.declined()
                    }
                },
            )
    }
}
