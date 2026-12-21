package net.frameos.app

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import net.frameos.kit.core.PlaneKind
import net.frameos.kit.services.Accounts

/** The tab bar's (or rail's) test tag. */
const val TAB_BAR = "tabs"

/** From this width the tabs are a rail at the side (a tablet, a phone on its side), else a bar at the bottom. */
val RAIL_MIN_WIDTH = 600.dp

/**
 * The tabs (the iOS app's MainTabs): Frames, Scenes, Photos, AI, Settings.
 * A bar under the pages on a phone, out of the way while the keyboard is up;
 * a rail beside them on a tablet.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TabBar(tabs: Tabs, content: @Composable () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        if (maxWidth >= RAIL_MIN_WIDTH) {
            Row(Modifier.fillMaxSize()) {
                NavigationRail(Modifier.testTag(TAB_BAR)) {
                    for (tab in Tab.entries) {
                        NavigationRailItem(
                            selected = tabs.shown == tab,
                            onClick = { tabs.select(tab) },
                            icon = { Icon(painterResource(tab.icon), null) },
                            label = { Text(tab.title) },
                        )
                    }
                }
                // The rail took the side's insets.
                Box(Modifier.weight(1f).fillMaxHeight().consumeWindowInsets(WindowInsets.safeDrawing.only(WindowInsetsSides.Start))) {
                    content()
                }
            }
        } else {
            val typing = WindowInsets.isImeVisible
            Column(Modifier.fillMaxSize()) {
                // The bar takes the bottom's insets while it shows.
                val below = if (typing) Modifier else Modifier.consumeWindowInsets(WindowInsets.navigationBars.only(WindowInsetsSides.Bottom))
                Box(Modifier.weight(1f).fillMaxWidth().then(below)) { content() }
                if (!typing) {
                    NavigationBar(Modifier.testTag(TAB_BAR)) {
                        for (tab in Tab.entries) {
                            NavigationBarItem(
                                selected = tabs.shown == tab,
                                onClick = { tabs.select(tab) },
                                icon = { Icon(painterResource(tab.icon), null) },
                                label = { Text(tab.title) },
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Every page that is not about one frame: the tabs' first pages and what they open. */
@Composable
fun AppPages(
    screen: Screen,
    app: AppModel,
    accounts: Accounts,
    state: Accounts.State,
    nav: Nav,
    back: () -> Unit,
    addAccount: (PlaneKind) -> Unit,
) {
    val current = state.current ?: return
    when (screen) {
        Screen.Frames -> FramesScreen(
            app, accounts, state, openFrame = { nav.open(Screen.FramePage(it)) }, open = nav::open,
            addFrame = { nav.open(Screen.AddFrame(Screen.AddFrame.Step.CHOOSE)) }, addAccount = addAccount,
        )
        is Screen.AddFrame -> AddFrameScreen(screen, app, current.kind, nav::open, back) { frame ->
            app.replace(frame)
            nav.frameAdded(frame.id)
        }
        Screen.Store -> CatalogScreen(app, null, current.kind, nav::open, back = null, installed = {})
        is Screen.Album -> PhotosScreen(app, screen.path, nav::open, if (screen.path.isEmpty()) null else back)
        is Screen.Photo -> PhotoScreen(app, screen.entry, back)
        Screen.Chats -> ChatsScreen(app, nav::open)
        is Screen.Chat -> ChatScreen(app, current.kind, screen, back)
        Screen.Settings -> SettingsScreen(app, accounts, state, nav::open, addAccount)
        Screen.ServiceKeys -> ServiceKeysScreen(app, current.kind, back)
        is Screen.DeleteAccount -> DeleteAccountScreen(app, state, screen.accountId, back)
        is Screen.OfFrame -> Unit
    }
}
