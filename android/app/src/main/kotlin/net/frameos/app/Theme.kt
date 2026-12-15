package net.frameos.app

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.colorResource

/** The FrameOS colors (the logo's three squares), the accent as the iOS app has it in each appearance. */
object Brand {
    val teal = Color(0xFF1F7D6B)
    val tealOnDark = Color(0xFF4DAD94)
    val green = Color(0xFF8BAA3A)
    val gold = Color(0xFFC8A247)
}

/** A frame's state at a glance (the iOS app's StatusDot and tags). */
object StatusColors {
    val good = Color(0xFF2E9D4E)
    val busy = Color(0xFF2F74D0)
    val warn = Color(0xFFE08A1E)
    val bad = Color(0xFFD13C34)
    val idle = Color(0xFF8A8F98)
}

@Composable
fun FrameOsTheme(content: @Composable () -> Unit) {
    val background = colorResource(R.color.background)
    val colors = if (isSystemInDarkTheme()) {
        darkColorScheme(
            primary = Brand.tealOnDark, secondary = Brand.green, tertiary = Brand.gold, background = background, surface = background,
        )
    } else {
        lightColorScheme(
            primary = Brand.teal, secondary = Brand.green, tertiary = Brand.gold, background = background, surface = background,
        )
    }
    MaterialTheme(colorScheme = colors, content = content)
}
