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
import com.hmelj.app.data.db.MailListSpec
import com.hmelj.app.data.net.ServerJson
import com.hmelj.app.ui.list.MailListScreen
import com.hmelj.app.ui.list.MailListViewModel
import com.hmelj.app.ui.login.LoginScreen
import com.hmelj.app.ui.login.LoginViewModel
import com.hmelj.app.ui.mail.MailScreen
import com.hmelj.app.ui.search.SearchScreen
import com.hmelj.app.ui.search.SearchViewModel
import com.hmelj.app.ui.settings.NotificationsScreen
import com.hmelj.app.ui.settings.OfflineScreen
import com.hmelj.app.ui.settings.ReadingScreen
import com.hmelj.app.ui.settings.SettingsScreen
import com.hmelj.app.ui.settings.SwipesScreen
import com.hmelj.app.ui.sort.SortOverlay
import com.hmelj.app.ui.views.OutboxScreen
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

@Composable
fun HmeljApp(
    /** Es gibt etwas zu sehen. Mit Wahr, wenn das die Liste mit ihren Mails ist. */
    onVisible: (list: Boolean) -> Unit,
) {
    val app = LocalContext.current.applicationContext as HmeljApplication
    val session by app.sessions.session.collectAsStateWithLifecycle()
    if (session == null) {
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
                onSearch = { navigation.navigate(SearchRoute(it)) { launchSingleTop = true } },
                onVisible = onVisible,
            )
        }
        composable<SearchRoute> { entry ->
            SearchScreen(
                viewModel(factory = SearchViewModel.Factory), app, onBack = { leave(entry) },
                onOpenMail = { navigation.navigate(MailRoute(it)) { launchSingleTop = true } },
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
        composable<OutboxRoute> { entry -> OutboxScreen(app, onBack = { leave(entry) }) }
        composable<SettingsRoute> { entry ->
            SettingsScreen(
                app, onBack = { leave(entry) }, onOffline = { navigation.navigate(OfflineRoute) { launchSingleTop = true } },
                onNotifications = { navigation.navigate(NotificationsRoute) { launchSingleTop = true } },
                onSwipes = { navigation.navigate(SwipesRoute) { launchSingleTop = true } }, onReading = { navigation.navigate(ReadingRoute) { launchSingleTop = true } },
            )
        }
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
    AnnounceFailures(app) { navigation.navigate(OutboxRoute) { launchSingleTop = true } }
    LaunchedEffect(request) {
        val wanted = request ?: return@LaunchedEffect
        navigation.popBackStack(ListRoute, inclusive = false)
        app.push.resolve(wanted)?.let { navigation.navigate(MailRoute(it)) }
        app.push.opened(wanted)
    }
}

/** Seitenwechsel, siehe DESIGN.md, Abschnitt 10. */
private val PAGE = tween<IntOffset>(250)
