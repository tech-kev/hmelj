package com.hmelj.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.hmelj.app.ui.HmeljApp
import com.hmelj.app.ui.theme.HmeljTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            HmeljTheme { HmeljApp(onListVisible = ::reportFullyDrawn) }
        }
    }
}
