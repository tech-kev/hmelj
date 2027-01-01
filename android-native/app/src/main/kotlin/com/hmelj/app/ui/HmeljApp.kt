package com.hmelj.app.ui

import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.IntOffset
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavDestination.Companion.hasRoute
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.hmelj.app.HmeljApplication
import com.hmelj.app.data.actions.outboxEntries
import com.hmelj.app.data.db.DraftEntity
import com.hmelj.app.data.db.DraftError
import com.hmelj.app.data.db.DraftState
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.db.RecallStage
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.push.OpenRequest
import com.hmelj.app.sync.ComposeDocuments
import com.hmelj.app.ui.compose.ComposeOverlay
import com.hmelj.app.ui.compose.ComposeScreen
import com.hmelj.app.ui.compose.ComposeViewModel
import com.hmelj.app.ui.compose.failedTitle
import com.hmelj.app.ui.compose.hasFailed
import com.hmelj.app.ui.compose.reasonOf
import com.hmelj.app.ui.compose.subjectOf
import com.hmelj.app.ui.list.MailListScreen
import com.hmelj.app.ui.list.MailListViewModel
import com.hmelj.app.ui.login.LoginScreen
import com.hmelj.app.ui.login.LoginViewModel
import com.hmelj.app.ui.mail.MailScreen
import com.hmelj.app.ui.search.SearchScreen
import com.hmelj.app.ui.search.SearchViewModel
import com.hmelj.app.ui.settings.AppearanceScreen
import com.hmelj.app.ui.settings.LockSettingsScreen
import com.hmelj.app.ui.settings.NotificationsScreen
import com.hmelj.app.ui.settings.OfflineScreen
import com.hmelj.app.ui.settings.ReadingScreen
import com.hmelj.app.ui.settings.SettingsScreen
import com.hmelj.app.ui.settings.SwipesScreen
import com.hmelj.app.ui.settings.WritingScreen
import com.hmelj.app.ui.sort.SortOverlay
import com.hmelj.app.ui.views.FollowUpScreen
import com.hmelj.app.ui.views.OutboxScreen
import com.hmelj.app.ui.views.ScheduledScreen
import com.hmelj.app.ui.views.SnoozedScreen
import com.hmelj.app.ui.views.failedTitle
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.Serializable

@Serializable
object ListRoute

/** [list]: die Ansicht, aus der die Mail geöffnet wurde, als JSON. Null aus Suche und Benachrichtigung. */
@Serializable
data class MailRoute(val mailId: Long, val list: String? = null, val peeking: Boolean = false)

@Serializable
object SnoozedRoute

@Serializable
object OutboxRoute

@Serializable
object ScheduledRoute

@Serializable
object FollowUpRoute

@Serializable
data class ComposeRoute(val draftId: Long)

@Serializable
object WritingRoute

/** [accountId] null: in allen Konten. */
@Serializable
data class SearchRoute(val accountId: String?)

@Serializable
object SettingsRoute

@Serializable
object NotificationsRoute

@Serializable
object SwipesRoute

@Serializable
object ReadingRoute

@Serializable
object AppearanceRoute

@Serializable
object LockRoute

@Serializable
object OfflineRoute

/** Neu anmelden, wenn die Sitzung abgelaufen ist. Die Mails bleiben dahinter lesbar. */
@Serializable
object SignInRoute

/** Was endgültig gescheitert ist, sagt die Leiste genau einmal. Danach steht es im Postausgang. */
@Composable
private fun AnnounceFailures(app: HmeljApplication, onShow: () -> Unit) {
    val show by rememberUpdatedState(onShow)
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            outboxEntries(app.database).map { entries -> entries.filter { it.failed } }.distinctUntilChanged().collect { failed ->
                val known = app.prefs.announcedFailures
                val new = failed.filter { it.batch !in known }
                // Nur was es noch gibt, sonst wächst die Liste ewig.
                app.prefs.announcedFailures = failed.mapTo(HashSet()) { it.batch }
                if (new.isNotEmpty()) app.messages.say(if (new.size == 1) failedTitle(new.single()) else "${new.size} Aktionen haben nicht geklappt", "Ansehen") { show() }
            }
        }
    }
}

/** Dasselbe für Mails, die nicht hinausgingen. */
@Composable
private fun AnnounceUnsent(app: HmeljApplication, onShow: () -> Unit) {
    val show by rememberUpdatedState(onShow)
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            app.database.drafts().observeSending().map { all -> all.filter { it.hasFailed } }.distinctUntilChanged().collect { failed ->
                fun keyOf(draft: DraftEntity) = "${draft.id}/${draft.sendKey}/${draft.state}"
                val known = app.prefs.announcedMails
                val new = failed.filter { keyOf(it) !in known }
                app.prefs.announcedMails = failed.mapTo(HashSet(), ::keyOf)
                val one = new.singleOrNull()
                when {
                    new.isEmpty() -> Unit
                    one == null -> app.messages.say("${new.size} Mails wurden nicht gesendet", "Ansehen") { show() }
                    one.state == DraftState.FAILED && one.sendId == null && one.error != DraftError.FATE && one.error != DraftError.MAYBE_SENT -> app.messages.say("Nicht gesendet: ${subjectOf(one.subject)}. ${reasonOf(one)}", "Bearbeiten") { app.outgoing.editAgain(one.id) }
                    else -> app.messages.say("${failedTitle(one)}: ${subjectOf(one.subject)}", "Ansehen") { show() }
                }
            }
        }
    }
}

/** Was sich nicht zurückholen ließ. Es steht in der Datenbank, denn erfahren kann die App es auch ohne Nutzer. */
@Composable
private fun AnnounceRecalls(app: HmeljApplication) {
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            app.database.drafts().observeRecalls().collect { all ->
                for (row in all) {
                    if (row.stage != RecallStage.GONE && row.stage != RecallStage.REFUSED) continue
                    app.messages.say(
                        if (row.stage == RecallStage.GONE) "„${subjectOf(row.subject)}“ wurde schon gesendet oder auf einem anderen Gerät zurückgeholt"
                        else "Der Server gibt „${subjectOf(row.subject)}“ nicht zurück",
                    )
                    app.database.drafts().recallDone(row.key)
                    app.documents.refresh(ComposeDocuments.MOVING)
                }
            }
        }
    }
}

@Composable
fun HmeljApp(
    /** Es gibt etwas zu sehen. Mit Wahr, wenn das die Liste mit ihren Mails ist. */
    onVisible: (list: Boolean) -> Unit,
) {
    val app = LocalContext.current.applicationContext as HmeljApplication
    val session by app.sessions.session.collectAsStateWithLifecycle()
    // Aus der früheren App kam nur die Adresse: Ohne Anmeldung gibt es noch nichts zu zeigen.
    if (session == null || session?.let { it.expired && it.username.isEmpty() } == true) {
        LaunchedEffect(Unit) { onVisible(false) }
        return LoginScreen(viewModel(factory = LoginViewModel.Factory))
    }
    val navigation = rememberNavController()
    val page by navigation.currentBackStackEntryAsState()
    // Nach einem Neustart durch Android steht die App gleich wieder auf einer anderen Seite.
    LaunchedEffect(page) { if (page?.destination?.hasRoute<ListRoute>() == false) onVisible(false) }
    val request by app.push.requested.collectAsStateWithLifecycle()
    // Nur die Seite, die gerade zu sehen ist, geht zurück. Zweimal schnell getippt verschwände sonst auch die Liste.
    fun leave(entry: NavBackStackEntry) {
        if (navigation.currentBackStackEntry == entry) navigation.popBackStack()
    }
    NavHost(
        navigation, startDestination = ListRoute, modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background),
        // Seitlich und ohne Durchblenden: Dafür zeichnete Android die ganze Seite in ein Zwischenbild, und daran stürzte die Webansicht einer langen Mail ab.
        enterTransition = { slideInHorizontally(PAGE) { it } }, exitTransition = { slideOutHorizontally(PAGE) { -it / 4 } },
        popEnterTransition = { slideInHorizontally(PAGE) { -it / 4 } }, popExitTransition = { slideOutHorizontally(PAGE) { it } },
    ) {
        composable<ListRoute> {
            MailListScreen(
                viewModel = viewModel(factory = MailListViewModel.Factory),
                app = app,
                onSettings = { navigation.navigate(SettingsRoute) { launchSingleTop = true } },
                onOffline = { navigation.navigate(OfflineRoute) { launchSingleTop = true } },
                onSignIn = { navigation.navigate(SignInRoute) { launchSingleTop = true } },
                onOpenMail = { id, list -> navigation.navigate(MailRoute(id, ServerJson.encodeToString(MailListSpec.serializer(), list))) { launchSingleTop = true } },
                onSnoozed = { navigation.navigate(SnoozedRoute) { launchSingleTop = true } },
                onOutbox = { navigation.navigate(OutboxRoute) { launchSingleTop = true } },
                onScheduled = { navigation.navigate(ScheduledRoute) { launchSingleTop = true } },
                onFollowUps = { navigation.navigate(FollowUpRoute) { launchSingleTop = true } },
                onSearch = { navigation.navigate(SearchRoute(it)) { launchSingleTop = true } },
                onVisible = onVisible,
            )
        }
        composable<SearchRoute> { entry ->
            SearchScreen(
                viewModel(factory = SearchViewModel.Factory), app, onBack = { leave(entry) },
                onOpenMail = { id -> app.outgoing.openMail(id) { if (navigation.currentBackStackEntry == entry) navigation.navigate(MailRoute(id)) { launchSingleTop = true } } },
            )
        }
        composable<MailRoute> { entry ->
            val route = remember(entry) { entry.toRoute<MailRoute>() }
            val list = remember(route) { route.list?.let { ServerJson.decodeFromString(MailListSpec.serializer(), it) } }
            MailScreen(
                route.mailId, list, app, onBack = { leave(entry) },
                onNext = { next -> if (navigation.currentBackStackEntry == entry) navigation.navigate(MailRoute(next, route.list)) { popUpTo<MailRoute> { inclusive = true } } }, peeking = route.peeking,
            )
        }
        composable<SnoozedRoute> { entry -> SnoozedScreen(app, onBack = { leave(entry) }, onOpenMail = { navigation.navigate(MailRoute(it, peeking = true)) { launchSingleTop = true } }) }
        composable<ScheduledRoute> { entry -> ScheduledScreen(app, onBack = { leave(entry) }) }
        composable<FollowUpRoute> { entry -> FollowUpScreen(app, onBack = { leave(entry) }, onOpenMail = { navigation.navigate(MailRoute(it)) { launchSingleTop = true } }) }
        composable<ComposeRoute> { entry -> ComposeScreen(remember(entry) { entry.toRoute<ComposeRoute>().draftId }, viewModel(factory = ComposeViewModel.Factory), app, onDone = { leave(entry) }) }
        composable<WritingRoute> { entry -> WritingScreen(app, onBack = { leave(entry) }) }
        composable<OutboxRoute> { entry -> OutboxScreen(app, onBack = { leave(entry) }) }
        composable<SettingsRoute> { entry ->
            SettingsScreen(
                app, onBack = { leave(entry) }, onOffline = { navigation.navigate(OfflineRoute) { launchSingleTop = true } },
                onNotifications = { navigation.navigate(NotificationsRoute) { launchSingleTop = true } },
                onSwipes = { navigation.navigate(SwipesRoute) { launchSingleTop = true } }, onReading = { navigation.navigate(ReadingRoute) { launchSingleTop = true } },
                onWriting = { navigation.navigate(WritingRoute) { launchSingleTop = true } },
                onAppearance = { navigation.navigate(AppearanceRoute) { launchSingleTop = true } }, onLock = { navigation.navigate(LockRoute) { launchSingleTop = true } },
            )
        }
        composable<AppearanceRoute> { entry -> AppearanceScreen(app, onBack = { leave(entry) }) }
        composable<LockRoute> { entry -> LockSettingsScreen(app, onBack = { leave(entry) }) }
        composable<SwipesRoute> { entry -> SwipesScreen(app, onBack = { leave(entry) }) }
        composable<ReadingRoute> { entry -> ReadingScreen(app, onBack = { leave(entry) }) }
        composable<NotificationsRoute> { entry -> NotificationsScreen(app, onBack = { leave(entry) }) }
        composable<OfflineRoute> { entry -> OfflineScreen(app, onBack = { leave(entry) }) }
        composable<SignInRoute> { entry ->
            LaunchedEffect(session?.expired) { if (session?.expired == false) navigation.popBackStack(ListRoute, inclusive = false) }
            LoginScreen(viewModel(factory = LoginViewModel.Factory), onBack = { leave(entry) })
        }
    }
    SortOverlay(app)
    ComposeOverlay(app)
    val draft by app.outgoing.toOpen.collectAsStateWithLifecycle()
    LaunchedEffect(draft) {
        val id = draft ?: return@LaunchedEffect
        // Jede Mail hat genau ein Fenster. Steht ihres schon unter einem anderen, geht es dorthin zurück.
        val top = navigation.currentBackStackEntry?.takeIf { it.destination.hasRoute<ComposeRoute>() }?.toRoute<ComposeRoute>()
        if (top?.draftId != id && !navigation.popBackStack(ComposeRoute(id), inclusive = false)) navigation.navigate(ComposeRoute(id))
        app.outgoing.opened(id)
    }
    AnnounceRecalls(app)
    AnnounceUnsent(app) { navigation.navigate(OutboxRoute) { launchSingleTop = true } }
    AnnounceFailures(app) { navigation.navigate(OutboxRoute) { launchSingleTop = true } }
    LaunchedEffect(request) {
        val wanted = request ?: return@LaunchedEffect
        navigation.popBackStack(ListRoute, inclusive = false)
        when (wanted.page) {
            OpenRequest.FOLLOW_UPS -> navigation.navigate(FollowUpRoute)
            OpenRequest.SCHEDULED -> navigation.navigate(ScheduledRoute)
        }
        app.push.resolve(wanted)?.let { navigation.navigate(MailRoute(it)) }
        app.push.opened(wanted)
    }
}

/** Seitenwechsel, siehe DESIGN.md, Abschnitt 10. */
private val PAGE = tween<IntOffset>(250)
