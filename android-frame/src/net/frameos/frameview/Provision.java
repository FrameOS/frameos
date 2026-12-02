package net.frameos.frameview;

import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;

/**
 * The one thing a new frame needs: boot/frame.json. The runtime is a native
 * bionic binary inside the APK (assets/frameos/frameos), so there is no
 * userland to download, no rootfs, no proot, and nothing to fetch from the
 * network on first start.
 */
final class Provision {
    private static final String TAG = "FrameOS";

    private Provision() {}

    /** True when this frame's config has been written. */
    static boolean ready(File files) {
        return new File(files, "boot/frame.json").isFile();
    }

    /** Writes boot/frame.json: this panel, no control plane yet. */
    static void writeConfig(File files, int width, int height, String timeZone,
                            String adminPassword) throws Exception {
        File boot = new File(files, "boot");
        if (!boot.isDirectory() && !boot.mkdirs()) throw new Exception("no " + boot);
        File assets = new File(files, "assets");
        assets.mkdirs();
        try (FileOutputStream out = new FileOutputStream(new File(boot, "frame.json"))) {
            out.write(frameJson(assets, width, height, timeZone, adminPassword).getBytes("UTF-8"));
        }
        Log.i(TAG, "frame.json: " + width + "x" + height);
    }

    static String frameJson(File assets, int width, int height, String timeZone,
                            String adminPassword) {
        return "{\n"
                + "  \"frameHost\": \"127.0.0.1\",\n"
                + "  \"framePort\": 8787,\n"
                // The frame's API asks for its own key (frame_access_key.nim):
                // the runtime mints one at its first start and keeps it here.
                + "  \"frameAccess\": \"private\",\n"
                + "  \"width\": " + width + ",\n"
                + "  \"height\": " + height + ",\n"
                + "  \"device\": \"android.frame\",\n"
                + "  \"rotate\": 0,\n"
                + "  \"debug\": false,\n"
                // No control plane on this frame: nothing to send logs to.
                + "  \"serverSendLogs\": false,\n"
                + "  \"timeZone\": \"" + timeZone + "\",\n"
                // Scene snapshots and saved assets: the app's own storage, the
                // only place bionic lets this process write (there is no /srv).
                + "  \"assetsPath\": " + jsonString(assets.getPath()) + ",\n"
                + "  \"frameAdminAuth\": {\"enabled\": true, \"user\": \"admin\", "
                + "\"pass\": " + jsonString(adminPassword) + "}\n"
                + "}\n";
    }

    private static String jsonString(String value) {
        return "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }
}
