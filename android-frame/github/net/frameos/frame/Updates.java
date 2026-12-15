package net.frameos.frame;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.util.Log;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Arrays;

/**
 * "Updates" in the settings: the next release's APK, from GitHub, for an app
 * that was installed from one by hand. Only in the APK a release carries:
 * Google Play's build has an empty class of this name (play/), and neither the
 * permission nor the file provider this needs (build-bundle.sh).
 *
 * Which release comes next is not this class's to say. It asks the runtime in
 * the APK (`libframeosrt.so upgrade --check`), which knows the releases that
 * have to run on the way to the newest one (docs/upgrade-stops.md). It is
 * asked as a program, not over its API, so a frame whose runtime no longer
 * stays up can still be updated.
 *
 * Android is what checks the file: it installs an APK over this one only when
 * the same key signed both.
 */
final class Updates extends LinearLayout {
    private static final String TAG = "FrameOSFrame";
    private static final int STEP_MS = 500;      // how often the download says how far it is

    private final MainActivity host;
    private final TextView status;
    private final Button button;
    private JSONObject release;                  // the one to install, as the runtime says it
    private boolean downloaded;                  // it is in UpdateFile's place, whole
    private boolean busy;

    /** For the settings sheet, below the rest of them. */
    static View section(MainActivity host) { return new Updates(host); }

    private Updates(MainActivity host) {
        super(host);
        this.host = host;
        setOrientation(VERTICAL);
        addView(Ui.text(host, "Updates", 18, Ui.TEXT));
        status = Ui.text(host, "FrameOS " + version() + " is installed.", 13, Ui.MUTED);
        addView(status);
        LinearLayout row = Ui.row(host);
        button = Ui.button(host, "Check for updates", v -> press());
        row.addView(button);
        addView(row);
        // What an update downloaded, installed since or not.
        UpdateFile.file(host).delete();
    }

    private String version() {
        PackageInfo own = own(0);
        return own == null ? "" : own.versionName;
    }

    private PackageInfo own(int flags) {
        try {
            return host.getPackageManager().getPackageInfo(host.getPackageName(), flags);
        } catch (PackageManager.NameNotFoundException impossible) {
            return null;
        }
    }

    private void press() {
        if (busy) return;
        if (release == null) check();
        else if (downloaded) install();
        else download();
    }

    private void show(String words, String action) {
        busy = action == null;
        status.setText(words);
        button.setEnabled(!busy);
        button.setAlpha(busy ? 0.5f : 1f);
        if (action != null) button.setText(action);
        button.setBackground(Ui.background(host, release == null ? Ui.BUTTON : Ui.ACCENT));
    }

    // ----------------------------------------------------------- the release

    private void check() {
        show("Checking…", null);
        new Thread(() -> {
            JSONObject answer;
            try {
                answer = ask();
            } catch (Exception e) {
                Log.w(TAG, "update check: " + e);
                answer = new JSONObject();
            }
            final JSONObject found = answer;
            host.runOnUiThread(() -> checked(found));
        }, "frame-update").start();
    }

    /** The runtime's answer is its last line; a linker's warning may come before it. */
    private JSONObject ask() throws Exception {
        Process asked = host.runtimeProcess("upgrade", "--check").start();
        String answer = "";
        try (BufferedReader in = new BufferedReader(new InputStreamReader(asked.getInputStream(), "UTF-8"))) {
            String line;
            while ((line = in.readLine()) != null) {
                if (line.startsWith("{")) answer = line;
                else Log.w(TAG, "update check: " + line);
            }
        } finally {
            asked.destroy();
        }
        return new JSONObject(answer);
    }

    private void checked(JSONObject found) {
        if (!found.optBoolean("update_available")) {
            String why = found.optString("latest_error");
            if (!why.isEmpty()) Log.w(TAG, "update check: " + why);
            show(found.has("latest_version") ? "FrameOS " + version() + " is the newest release."
                    : "Could not check for updates. Check that this device is on Wi-Fi, then try again."
                    + (why.isEmpty() ? "" : "\n" + why), "Check for updates");
            return;
        }
        release = found;
        Log.i(TAG, "update: " + found.optString("latest_version"));
        show(available(), "Install update");
    }

    private String available() {
        String words = "FrameOS " + release.optString("latest_version") + " is available.";
        JSONArray stops = release.optJSONArray("upgrade_stops");
        JSONObject stop = stops == null ? null : stops.optJSONObject(0);
        if (stop != null) {
            words += " It has to run before anything newer: " + stop.optString("reason")
                    + " Check again after it for FrameOS " + release.optString("newest_version") + ".";
        }
        return words + " Scenes and settings stay. The first time, Android asks whether this app may install apps.";
    }

    // ---------------------------------------------------------- the download

    private void download() {
        show("Downloading…", null);
        JSONObject asset = release.optJSONObject("latest_release");
        String url = asset == null ? "" : asset.optString("asset_url");
        new Thread(() -> {
            String problem;
            try {
                fetch(url, UpdateFile.file(host));
                problem = refused(UpdateFile.file(host));
            } catch (Exception e) {
                Log.w(TAG, "update download: " + e);
                problem = "The download did not finish. Check that this device is on Wi-Fi and has room for it, then try again.";
            }
            final String why = problem;
            host.runOnUiThread(() -> {
                downloaded = why == null;
                if (why != null) UpdateFile.file(host).delete();
                show(why == null ? available() : why, why == null ? "Install update" : "Try again");
                // Not over the picture of somebody who closed the settings meanwhile.
                if (downloaded && isShown()) install();
            });
        }, "frame-update").start();
    }

    private void fetch(String url, File target) throws Exception {
        File dir = target.getParentFile();
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("no " + dir);
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setConnectTimeout(20000);
            c.setReadTimeout(30000);
            // As it is: a length that counts the bytes read here.
            c.setRequestProperty("Accept-Encoding", "identity");
            if (c.getResponseCode() != 200) throw new IOException("http " + c.getResponseCode());
            long total = c.getContentLength(), got = 0, saidAt = 0;
            try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(target)) {
                byte[] buffer = new byte[65536];
                int read;
                while ((read = in.read(buffer)) > 0) {
                    out.write(buffer, 0, read);
                    got += read;
                    long now = System.currentTimeMillis();
                    if (now - saidAt < STEP_MS) continue;
                    saidAt = now;
                    final String words = "Downloading… " + megabytes(got)
                            + (total > 0 ? " of " + megabytes(total) : "") + " MB";
                    host.runOnUiThread(() -> status.setText(words));
                }
            }
            if (total > 0 && got != total) throw new IOException(got + " of " + total + " bytes");
        } finally {
            c.disconnect();
        }
    }

    private static long megabytes(long bytes) { return (bytes + 500_000) / 1_000_000; }

    /**
     * Why Android would not install this file over the app, in words it does
     * not use itself ("App not installed"); null when nothing is known against
     * it. Installing is still Android's decision.
     */
    private String refused(File apk) {
        PackageInfo next = host.getPackageManager()
                .getPackageArchiveInfo(apk.getPath(), PackageManager.GET_SIGNATURES);
        if (next == null || !host.getPackageName().equals(next.packageName)) {
            return "What was downloaded is not FrameOS Frame. Try again later.";
        }
        PackageInfo own = own(PackageManager.GET_SIGNATURES);
        if (own != null && own.signatures != null && next.signatures != null
                && own.signatures.length > 0 && next.signatures.length > 0
                && !Arrays.equals(own.signatures, next.signatures)) {
            return "This app is not from a FrameOS release (another key signed it), so Android will not install"
                    + " the release over it. Uninstalling it first takes the frame's scenes and settings with it.";
        }
        return null;
    }

    // ----------------------------------------------------------- the install

    /**
     * Android's own installer takes over: it asks, installs and offers to open
     * the app again. In a task of its own: this app's goes with the app as it
     * is replaced, and that offer with it.
     */
    private void install() {
        try {
            host.startActivity(new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(UpdateFile.uri(host), UpdateFile.TYPE)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (Exception e) {
            Log.w(TAG, "update install: " + e);
            show("This device has nothing that installs an app from a file.", "Try again");
        }
    }
}
