package com.hmelj.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.hmelj.app.HmeljApplication
import com.hmelj.app.ui.list.MailListScreen
import com.hmelj.app.ui.list.MailListViewModel
import com.hmelj.app.ui.login.LoginScreen
import com.hmelj.app.ui.login.LoginViewModel
import com.hmelj.app.ui.mail.MailScreen
import com.hmelj.app.ui.search.SearchScreen
import com.hmelj.app.ui.search.SearchViewModel
import com.hmelj.app.ui.settings.NotificationsScreen
import com.hmelj.app.ui.settings.OfflineScreen
import com.hmelj.app.ui.settings.SettingsScreen
import kotlinx.serialization.Serializable

@Serializable
object ListRoute

@Serializable
data class MailRoute(val mailId: Long)

/** [accountId] null: in allen Konten. */
@Serializable
data class SearchRoute(val accountId: String?)

@Serializable
object SettingsRoute

@Serializable
object NotificationsRoute

@Serializable
object OfflineRoute

/** Neu anmelden, wenn die Sitzung abgelaufen ist. Die Mails bleiben dahinter lesbar. */
@Serializable
object SignInRoute

@Composable
fun HmeljApp(onListVisible: () -> Unit) {
    val app = LocalContext.current.applicationContext as HmeljApplication
    val session by app.sessions.session.collectAsStateWithLifecycle()
    if (session == null) return LoginScreen(viewModel(factory = LoginViewModel.Factory))
    val navigation = rememberNavController()
    val request by app.push.requested.collectAsStateWithLifecycle()
    NavHost(navigation, startDestination = ListRoute, modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        composable<ListRoute> {
            MailListScreen(
                viewModel = viewModel(factory = MailListViewModel.Factory),
                downloads = app.downloads,
                onSettings = { navigation.navigate(SettingsRoute) { launchSingleTop = true } },
                onOffline = { navigation.navigate(OfflineRoute) { launchSingleTop = true } },
                onSignIn = { navigation.navigate(SignInRoute) { launchSingleTop = true } },
                onOpenMail = { navigation.navigate(MailRoute(it)) { launchSingleTop = true } },
                onSearch = { navigation.navigate(SearchRoute(it)) { launchSingleTop = true } },
                onVisible = onListVisible,
            )
        }
        composable<SearchRoute> {
            SearchScreen(
                viewModel(factory = SearchViewModel.Factory), onBack = { navigation.popBackStack() },
                onOpenMail = { navigation.navigate(MailRoute(it)) { launchSingleTop = true } },
            )
        }
        composable<MailRoute> { entry ->
            MailScreen(mailId = entry.toRoute<MailRoute>().mailId, app = app, onBack = { navigation.popBackStack() })
        }
        composable<SettingsRoute> {
            SettingsScreen(
                app, onBack = { navigation.popBackStack() }, onOffline = { navigation.navigate(OfflineRoute) { launchSingleTop = true } },
                onNotifications = { navigation.navigate(NotificationsRoute) { launchSingleTop = true } },
            )
        }
        composable<NotificationsRoute> { NotificationsScreen(app, onBack = { navigation.popBackStack() }) }
        composable<OfflineRoute> { OfflineScreen(app, onBack = { navigation.popBackStack() }) }
        composable<SignInRoute> {
            LaunchedEffect(session?.expired) { if (session?.expired == false) navigation.popBackStack(ListRoute, inclusive = false) }
            LoginScreen(viewModel(factory = LoginViewModel.Factory), onBack = { navigation.popBackStack() })
        }
    }
    LaunchedEffect(request) {
        val wanted = request ?: return@LaunchedEffect
        navigation.popBackStack(ListRoute, inclusive = false)
        app.push.resolve(wanted)?.let { navigation.navigate(MailRoute(it)) }
        app.push.opened(wanted)
    }
}
