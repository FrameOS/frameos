package net.frameos.frame;

import android.view.View;

/**
 * Google Play's build has no updates of its own: Play installs them, and
 * allows an app no other way. The APK a FrameOS release carries has the other
 * class of this name (github/, docs/android-frame.md "Updating itself").
 */
final class Updates {
    private Updates() { }

    static View section(MainActivity host) { return null; }
}
