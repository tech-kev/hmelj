package com.hmelj.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.hmelj.app.HmeljApplication
import com.hmelj.app.ui.list.MailListScreen
import com.hmelj.app.ui.list.MailListViewModel
import com.hmelj.app.ui.mail.MailScreen
import kotlinx.serialization.Serializable

@Serializable
object ListRoute

@Serializable
data class MailRoute(val mailId: Long)

@Composable
fun HmeljApp(onListVisible: () -> Unit) {
    val app = LocalContext.current.applicationContext as HmeljApplication
    val navigation = rememberNavController()
    NavHost(navigation, startDestination = ListRoute, modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        composable<ListRoute> {
            MailListScreen(
                viewModel = viewModel(factory = MailListViewModel.Factory),
                onOpenMail = { navigation.navigate(MailRoute(it)) { launchSingleTop = true } },
                onVisible = onListVisible,
            )
        }
        composable<MailRoute> { entry ->
            MailScreen(mailId = entry.toRoute<MailRoute>().mailId, mails = app.mails, onBack = { navigation.popBackStack() })
        }
    }
}
