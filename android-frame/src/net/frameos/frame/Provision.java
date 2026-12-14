package net.frameos.frame;

import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;

/**
 * The one thing a new frame needs: boot/frame.json. The runtime is a native
 * bionic library inside the APK (lib/<abi>/libframeosrt.so, extracted by the
 * installer into nativeLibraryDir), so there is no userland to download, no
 * rootfs, no proot, and nothing to fetch from the network on first start.
 */
final class Provision {
    private static final String TAG = "FrameOS";

    private static final String HOST = "127.0.0.1";

    private Provision() {}

    /**
     * What a new frame is called until its owner names it: the tablet's make
     * and model ("Samsung SM-T510"). A frame.json without a name is named after
     * `frameHost`, and "127.0.0.1" is what FrameOS Cloud was told.
     */
    private static String deviceName() {
        String make = android.os.Build.MANUFACTURER, model = android.os.Build.MODEL;
        if (model == null || model.trim().isEmpty()) return "Android frame";
        String name = make == null || make.isEmpty() || make.equals(android.os.Build.UNKNOWN) || model.toLowerCase().startsWith(make.toLowerCase())
                ? model : make + " " + model;
        return name.substring(0, 1).toUpperCase() + name.substring(1);
    }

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
                + "  \"name\": " + jsonString(deviceName()) + ",\n"
                + "  \"frameHost\": \"" + HOST + "\",\n"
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

    /**
     * A frame provisioned by the first version of this app answered on
     * `frameAccess: "public"` and logged in with the same password on every
     * frame, and later ones gave a frame no name. Rewritten once, before the
     * runtime starts (it mints the API key then), and never touched again: the
     * runtime is otherwise the only writer of this file. A password or a name
     * the owner has changed is left alone.
     */
    static void upgradeConfig(File files, String password) throws Exception {
        File config = new File(files, "boot/frame.json");
        if (!config.isFile()) return;
        org.json.JSONObject json = new org.json.JSONObject(readText(config));
        boolean changed = false;
        if ("public".equals(json.optString("frameAccess", ""))) {
            json.put("frameAccess", "private");
            changed = true;
        }
        // The runtime's stand-in for no name (config.nim). A backend's frame is
        // called what the backend calls it.
        String name = json.optString("name", "");
        if ((name.isEmpty() || name.equals(HOST)) && json.optString("serverHost", "").isEmpty()) {
            json.put("name", deviceName());
            changed = true;
        }
        org.json.JSONObject admin = json.optJSONObject("frameAdminAuth");
        if (admin != null) {
            String pass = admin.optString("pass", "");
            if (pass.isEmpty() || pass.equals(MainActivity.DEFAULT_PASSWORD)) {
                admin.put("pass", password);
                changed = true;
            }
        }
        if (!changed) return;
        File temp = new File(config.getPath() + ".new");
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(json.toString(2).getBytes("UTF-8"));
        }
        if (!temp.renameTo(config)) throw new Exception("cannot replace " + config);
        Log.i(TAG, "frame.json: brought up to date");
    }

    private static String readText(File file) throws Exception {
        java.io.ByteArrayOutputStream body = new java.io.ByteArrayOutputStream();
        try (java.io.InputStream in = new java.io.FileInputStream(file)) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) > 0) body.write(buffer, 0, read);
        }
        return body.toString("UTF-8");
    }
}
