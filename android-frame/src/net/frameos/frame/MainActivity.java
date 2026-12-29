package net.frameos.frame;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.media.AudioManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.Network;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.net.LocalSocketAddress;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.MemoryFile;
import android.provider.Settings;
import android.system.Os;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.OrientationEventListener;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.RandomAccessFile;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.MappedByteBuffer;
import java.nio.channels.FileChannel;
import java.security.SecureRandom;
import java.util.Calendar;
import java.util.List;

/**
 * The panel half of the FrameOS Android frame: the picture the driver
 * publishes in shared memory, and touches back over a Unix socket.
 *
 * The window is locked to the display's natural orientation and never
 * resizes. The device's physical angle comes from the accelerometer and is
 * sent to the runtime as frame.json's `rotate`; the scene is drawn at the
 * rotated size and the picture is turned by this app's canvas (the GPU), so
 * the panel stays 1280x800 and a finger is always a panel pixel.
 *
 * Three bitmaps and a rule: a slot is written only when it is neither the one
 * the view draws next nor the one it is drawing now, and a frame counts as
 * delivered only once it reached the screen. A plain View (not a SurfaceView)
 * because the window composites it: a SurfaceView's layer is not captured and
 * not shown over an opaque window on the emulator this was built against.
 */
public class MainActivity extends Activity {
    private static final String TAG = "FrameOSFrame";
    private static final int HEADER_WORDS = 8;
    private static final int SLOTS = 3;
    private static final int SHM_SLOTS = 2;   // what the driver publishes into
    private static final String SOCKET_NAME = "frameos-input";
    // The runtime takes the frame's fd from this one (jni/frameosshm.c): an
    // inherited fd is impossible, since Android closes every fd but 0/1/2 when
    // it spawns a process.
    private static final String SHM_SOCKET = "frameos-shm";
    // The runtime logs into logcat: a ring buffer in RAM that rotates itself.
    // A file would live on the flash, and a tmpfs needs root.
    private static final String RUNTIME_TAG = "FrameOS";

    static {
        try {
            System.loadLibrary("frameosshm");
        } catch (Throwable t) {
            Log.w(TAG, "no libframeosshm: the runtime writes frame.bin instead");
        }
    }
    private static native int sendFd(FileDescriptor socket, int fd, String msg);

    /** The region, mapped read-only here: `jni/frameosshm.c`. */
    private static native ByteBuffer mapFrameRegion(int fd, int length);
    private static native void unmapFrameRegion(ByteBuffer region);

    private final Object lock = new Object();
    private final Bitmap[] slots = new Bitmap[SLOTS];
    private final boolean[] busy = new boolean[SLOTS];
    private final int[] slotRotate = new int[SLOTS];   // the turn of that picture
    // The picture lives in an ashmem region this app owns and the runtime maps
    // by the inherited fd: RAM only, no file on the frame's flash, and no root
    // for either side. `frameFd` is a dup so nothing closes it behind the map.
    private MemoryFile frameMemory;
    private volatile int frameFd = -1;
    private int frameBytes;
    private ByteBuffer frameMap;
    private int newest = -1;           // a published frame the view has not drawn
    private volatile int lastSlot = -1; // the last frame that reached the screen
    private volatile boolean running = true;   // until this screen is destroyed
    private volatile int width = 1280, height = 800;      // the picture (scene canvas)
    private volatile int rotate = 0;                      // the picture's turn
    private volatile int requestedRotate = -1;            // the last rotate asked for
    private volatile int deviceRotate = -1;               // the settled physical angle
    private volatile long lastRotateMs;                   // when the last save landed
    // The canvas the runtime draws on and measures touches against: frame.json's
    // width/height, which may be smaller than the panel (the app scales the
    // picture up). 0 until the file is read.
    private volatile int canvasW, canvasH;

    private Frame view;
    private volatile OutputStream out;
    private final Object writing = new Object();   // one writer at a time on `out`
    private Sound sound;                           // the frame's sound (Sound.java), null without its library
    private final Door inputDoor = new Door(SOCKET_NAME);
    private final Door shmDoor = new Door(SHM_SOCKET);
    private volatile LocalSocket driver;   // the runtime's end of the first, while there is one
    private boolean served;
    private boolean drawnOnce;
    private volatile long reloadStartedMs;
    private volatile long lastNoFrameMs;
    private OrientationEventListener orientation;
    // The frame's accelerometer (docs/accelerometer.md): its readings to the
    // runtime as `a x y z`, so a scene falls the way the frame is tipped.
    // The raw accelerometer, not the system's filtered gravity: a shake is
    // the reading's jolt away from gravity, and the driver's gestures need it.
    private SensorManager sensorManager;
    private Sensor gravitySensor;
    private final SensorEventListener gravityListener = new SensorEventListener() {
        @Override public void onSensorChanged(SensorEvent event) {
            sendAccelerometer(event.values[0], event.values[1], event.values[2]);
        }
        @Override public void onAccuracyChanged(Sensor sensor, int accuracy) { }
    };
    private Runnable rotateRunnable;
    private volatile int pendingRotate = -1;
    private volatile String sessionCookie;
    private volatile long loginRefusedAt = -LOGIN_PAUSE_MS;
    private static final long LOGIN_PAUSE_MS = 60_000;
    private String frameId;
    private final Object rotateLock = new Object();
    private volatile int retrySeconds = 3;
    // Back twice in a row leaves the app when it is not the home screen.
    private static final long BACK_EXIT_MS = 2000;
    private static final String SETTINGS_HINT = "Settings: hold the top-left corner for a second";
    private long lastBackAt = 0;
    // The frame's admin login. The password is minted on the first start and
    // kept in this app's own storage, as a Pi's setup script generates one:
    // a shipped constant is the same password on every frame.
    static final String ADMIN_USER = "admin";
    /** The password the first prototype wrote into every frame. */
    static final String DEFAULT_PASSWORD = "frameos";
    private final Object adminPassLock = new Object();
    private String adminPass;               // under adminPassLock

    // The panel's own settings (Panel.java). `rotate` is the one value that
    // must also reach the runtime: the scene is rendered at the turned size.
    private static final int AUTO = -1;
    private static final int UNSET = -2;
    // This panel's controller (gslX680) stops reporting after multi-finger
    // gestures (upstream's four-finger tap also never fires: it sees three),
    // so the panel opens on a one-finger hold in the top-left corner. In dp: the
    // corner is a place on the glass, and 140 px of a tablet's dense panel is
    // half of what it is on that one.
    private static final int ADMIN_CORNER = 140;      // dp on either axis
    private static final long ADMIN_HOLD_MS = 900;
    private SharedPreferences prefs;
    private int storedRotate = AUTO;
    private Sheet sheet;    // the settings and what opens over them
    private Panel panel;
    // The night hours dim the panel to its lowest step, 1/255; the day
    // brightness stays the panel's slider. The task wakes once a minute to
    // catch the boundary, not to reapply.
    private static final float NIGHT_BRIGHTNESS = 1f / 255f;
    private static final long NIGHT_TICK_MS = 60000;
    private Handler nightHandler;
    private Runnable nightTask;
    private boolean nightActive;
    private volatile int lastFps;
    private volatile long lastFrameMs;

    // The four-finger tap: the peak finger count of the gesture running now,
    // and whether it already belongs to the panel (its touches are eaten).
    private Runnable holdTask;
    private float holdX, holdY;
    // chroot takes seconds to show up in pidof, and both the app start and the
    // watchdog can look at an empty pidof meanwhile. While a start is pending
    // nothing else may start.
    private volatile boolean startPending;
    private volatile Process runtime;
    private int densityDpi;                // the display's, as the runtime was told it
    // What the frame is doing before its runtime exists: "" when there is one.
    private volatile boolean provisioning;
    private volatile String provisionStatus = "";
    // A wedged render loop keeps the process and its memory and stops writing
    // to logcat. Silence is the signal, but only when the runtime was not the
    // one asking to be left alone until its next render.
    private static final long STALL_MS = 180000;
    // A scene may sleep far longer than STALL_MS between renders (Word clock
    // 300 s, Year progress a day): its own `render:sleep ms=N` line is the
    // deadline, plus enough slack to render and speak again.
    private static final long SLEEP_SLACK_MS = 60000;
    private long lastLogSize = -1;
    private long lastLogChangeMs;
    private volatile long sleepUntilMs;   // the runtime's own next-render time
    private volatile long runtimeBytes;   // what the runtime has said so far

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("frame", MODE_PRIVATE);
        storedRotate = prefs.getInt("rotate", UNSET);
        boolean firstRun = storedRotate == UNSET;
        if (firstRun) {
            // First start: the panel comes up once, so how the frame hangs is
            // chosen before a picture is on it. It is the panel's other job.
            storedRotate = AUTO;
            prefs.edit().putInt("rotate", AUTO).apply();
        }
        view = new Frame(this);
        panel = new Panel(this);
        sheet = new Sheet(this);
        sheet.addView(panel, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        FrameLayout root = new FrameLayout(this) {
            @Override public boolean dispatchTouchEvent(MotionEvent event) {
                return adminGesture(event) || super.dispatchTouchEvent(event);
            }
        };
        FrameLayout.LayoutParams fill = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT);
        root.addView(view, fill);
        // Centered: turned a quarter it is measured as wide as the window is
        // tall (Sheet.setTurn), and the turn is about its middle.
        root.addView(sheet, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT,
                Gravity.CENTER));
        setContentView(root);
        applyBrightness(brightness());
        applyNight();
        startNightClock();
        applyKeepOn(prefs.getBoolean("keepOn", true));
        // The volume keys are the frame's volume, whatever plays (docs/audio.md "The Android frame").
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        if (Sound.AVAILABLE) sound = new Sound(this, this::writeToRuntime);
        ensureInput();
        openFrameMemory();
        if (frameFd >= 0) new Thread(this::serveShm, "frame-shm").start();
        densityDpi = getResources().getConfiguration().densityDpi;
        startRuntime();
        new Thread(this::watchRuntime, "frame-watchdog").start();
        new Thread(this::readLoop, "frame-read").start();
        orientation = new OrientationEventListener(this) {
            @Override public void onOrientationChanged(int degrees) {
                if (degrees == ORIENTATION_UNKNOWN) return;
                scheduleRotate(snap(degrees));
            }
        };
        if (!orientation.canDetectOrientation()) {
            Log.w(TAG, "no orientation sensor: the frame stays at rotate " + storedRotate);
        }
        sensorManager = (SensorManager) getSystemService(SENSOR_SERVICE);
        if (sensorManager != null) {
            gravitySensor = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        }
        if (gravitySensor == null) {
            Log.w(TAG, "no accelerometer: scenes cannot tip the frame");
        }
        if (storedRotate >= 0) {
            // A fixed angle is the truth from the first moment: no sensor, and
            // no wait for one to settle. The save retries until the runtime is up.
            deviceRotate = storedRotate;
            requestRotate(storedRotate);
        }
        if (firstRun) showPanel();
    }

    /**
     * The runtime is this app's own child: a native bionic binary from the
     * APK, no root and no rootfs. It gets the panel size in its config, the
     * frame's ashmem fd over a socket, and nothing else.
     */
    private void startRuntime() {
        synchronized (lock) {
            if (startPending || provisioning) return;
            startPending = true;
        }
        sleepUntilMs = 0;   // the previous runtime's wait says nothing about this one
        new Thread(() -> {
            try {
                stopRuntime();
                File files = getFilesDir();
                File boot = new File(files, "boot");
                File tmp = new File(files, "tmp");
                new File(files, "ao").mkdirs();
                boot.mkdirs();
                tmp.mkdirs();
                if (!extractRuntime(files)) return;
                // The runtime refuses to boot without it, and a frame that was
                // never configured (or lost its file) still has to come up.
                if (!Provision.ready(files)) {
                    provisioning = true;
                    try {
                        Provision.writeConfig(files, panelWidth(), panelHeight(),
                                java.util.TimeZone.getDefault().getID(), adminPassword());
                    } catch (Exception e) {
                        Log.e(TAG, "frame.json: " + e);
                        provisionStatus = "no config: " + e;
                        return;
                    } finally {
                        provisioning = false;
                    }
                } else {
                    // A frame provisioned by the first version: public API and
                    // the same password everywhere. Upgraded once; the runtime
                    // mints the API key at this start.
                    try {
                        Provision.upgradeConfig(files, adminPassword());
                    } catch (Exception e) {
                        Log.w(TAG, "frame.json access: " + e);
                    }
                }
                Process started = runtimeProcess().start();
                runtime = started;
                // Closed while it started: nobody is left to stop it.
                if (!running) started.destroy();
                new Thread(() -> pumpRuntime(started), "frame-log").start();
                Log.i(TAG, "runtime pid " + runtimePid() + ", fd " + frameFd);
            } catch (Exception e) {
                Log.e(TAG, "runtime start failed: " + e);
            } finally {
                synchronized (lock) { startPending = false; }
            }
        }, "frame-runtime").start();
    }

    /** The runtime as a program, in the surroundings it needs here: alone the frame, else what `args` ask of it. */
    ProcessBuilder runtimeProcess(String... args) {
        List<String> command = new java.util.ArrayList<>();
        command.add(runtimePath());
        command.addAll(java.util.Arrays.asList(args));
        ProcessBuilder pb = new ProcessBuilder(command);
        File files = getFilesDir();
        File boot = new File(files, "boot");
        // The runtime's own relative paths (./state, ./assets, a scene's
        // relative image folder) are the Pi's /srv here: the app's files.
        pb.directory(files);
        pb.environment().put("FRAMEOS_ANDROID_DIR", new File(files, "ao").getPath());
        pb.environment().put("FRAMEOS_CONFIG", new File(boot, "frame.json").getPath());
        pb.environment().put("FRAMEOS_SCENES_JSON", new File(boot, "scenes.json").getPath());
        // /tmp does not exist on Android, and the runtime's temp files
        // (spools, image decodes) live on the app's own storage.
        pb.environment().put("TMPDIR", new File(files, "tmp").getPath());
        // What Android draws at, its owner's display size included: the
        // runtime's automatic scale follows it (frameos/render_scale.nim).
        pb.environment().put("FRAMEOS_DISPLAY_SCALE", String.valueOf(getResources().getDisplayMetrics().density));
        // OpenSSL is loaded at run time by soname, and the cloud key's
        // Ed25519 dlopens libcrypto by path: both travel in the APK's
        // lib/<abi>/ and are unpacked by the installer.
        String nativeDir = getApplicationInfo().nativeLibraryDir;
        pb.environment().put("LD_LIBRARY_PATH", nativeDir);
        pb.environment().put("FRAMEOS_LIBCRYPTO_PATH", nativeDir + "/libcrypto.so");
        // Android's anchors are MD5-named, which OpenSSL 3 will not
        // look up in a directory: one bundle, and the runtime loads it.
        File ca = writeCertBundle(files);
        if (ca != null) pb.environment().put("FRAMEOS_CA_FILE", ca.getPath());
        pb.redirectErrorStream(true);
        return pb;
    }

    /** Drains the runtime's output into logcat, counting it for the watchdog. */
    private void pumpRuntime(Process p) {
        long bytes = 0;
        runtimeBytes = 0;
        try (BufferedReader in = new BufferedReader(
                new InputStreamReader(p.getInputStream()), 8192)) {
            String line;
            while ((line = in.readLine()) != null) {
                bytes += line.length() + 1;
                runtimeBytes = bytes;
                long asleep = sleepMs(line);
                if (asleep > 0) sleepUntilMs = System.currentTimeMillis() + asleep + SLEEP_SLACK_MS;
                Log.i(RUNTIME_TAG, line.length() > 2000 ? line.substring(0, 2000) : line);
            }
        } catch (Exception e) {
            Log.w(TAG, "runtime output: " + e);
        }
    }

    private boolean runtimeAlive() {
        return alive(runtime);
    }

    /** The wait a `render:sleep` line announces, or 0 for any other line. */
    private static long sleepMs(String line) {
        int at = line.indexOf("\"render:sleep\"");
        if (at < 0) return 0;
        at = line.indexOf("\"ms\":", at);
        if (at < 0) return 0;
        int end = at + 5;
        while (end < line.length()
                && (Character.isDigit(line.charAt(end)) || line.charAt(end) == '.')) end++;
        try {
            return (long) Double.parseDouble(line.substring(at + 5, end));
        } catch (Exception notANumber) {
            return 0;
        }
    }

    /** `Process.isAlive` is API 26; `exitValue` throws while the process runs. */
    private static boolean alive(Process p) {
        if (p == null) return false;
        try {
            p.exitValue();
            return false;
        } catch (IllegalThreadStateException running) {
            return true;
        }
    }

    private int runtimePid() {        Process p = runtime;
        try {
            // The concrete class the framework spawns is its own; the pid is a
            // field of it, not of java.lang.Process.
            java.lang.reflect.Field f = p.getClass().getDeclaredField("pid");
            f.setAccessible(true);
            return (Integer) f.get(p);
        } catch (Exception e) {
            Log.w(TAG, "no pid of " + p.getClass().getName() + ": " + e);
            return -1;
        }
    }

    /**
     * The runtime, the OpenSSL libraries it dlopens and the JNI piece travel in
     * the APK as native libraries the installer extracts: nativeLibraryDir is
     * the one place Android 10 and later run code from, and a file there is
     * read-only, which Android 14's dynamic code loading wants. Only the
     * default scene's picture is still an asset, unpacked on start when the
     * APK is newer than the last unpack (so an update replaces it, and a
     * same-size rebuild is not missed).
     */
    private boolean extractRuntime(File files) {
        File stamp = new File(files, "runtime.stamp");
        String version;
        try {
            version = String.valueOf(getPackageManager()
                    .getPackageInfo(getPackageName(), 0).lastUpdateTime);
        } catch (Exception e) {
            version = String.valueOf(System.currentTimeMillis());
        }
        if (version.equals(readSmallFile(stamp))
                && new File(files, "assets/bird.png").isFile()) return true;
        // Builds from before the move left these in the app's own storage: the
        // installer's are what runs now, and 40+ MB is not kept twice.
        new File(files, "bin/frameos").delete();
        new File(files, "lib/libssl.so").delete();
        new File(files, "lib/libcrypto.so").delete();
        new File(files, "assets").mkdirs();
        // The default scene's first picture (src/scenes/default.nim).
        extract("frameos/bird.png", new File(files, "assets/bird.png"));
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(stamp)) {
            out.write(version.getBytes("UTF-8"));
        } catch (Exception e) {
            Log.w(TAG, "runtime stamp: " + e);
        }
        return true;
    }

    /**
     * The system trust anchors as one PEM file. Android keeps them in
     * /system/etc/security/cacerts named by their old (MD5) subject hash;
     * OpenSSL 3 hashes a CA directory by SHA1, so loading that directory
     * silently trusts nothing. Written once; a system update is not expected
     * on a frame.
     */
    private synchronized File writeCertBundle(File files) {
        File bundle = new File(files, "etc/ssl/certs/ca-certificates.crt");
        if (bundle.length() > 0) return bundle;
        File[] certs = new File("/system/etc/security/cacerts").listFiles();
        if (certs == null || certs.length == 0) return null;
        File dir = bundle.getParentFile();
        if (dir != null && !dir.isDirectory() && !dir.mkdirs()) return null;
        try (OutputStream out = new java.io.FileOutputStream(bundle)) {
            byte[] buffer = new byte[8192];
            for (File cert : certs) {
                try (InputStream in = new FileInputStream(cert)) {
                    int got;
                    while ((got = in.read(buffer)) > 0) out.write(buffer, 0, got);
                }
                out.write('\n');
            }
            Log.i(TAG, "ca bundle: " + certs.length + " anchors");
            return bundle;
        } catch (Exception e) {
            Log.w(TAG, "ca bundle: " + e);
            return null;
        }
    }

    private boolean extract(String asset, File target) {
        try {
            // A previous unpack left the file read-only (setReadable below), so
            // a new one cannot be written over it: EACCES on the second install.
            if (target.exists() && !target.delete()) {
                target.setWritable(true, true);
            }
            try (InputStream from = getAssets().open(asset);
                 OutputStream to = new java.io.FileOutputStream(target)) {
                byte[] buffer = new byte[65536];
                int got;
                while ((got = from.read(buffer)) > 0) to.write(buffer, 0, got);
            }
            target.setReadable(true, true);
            target.setExecutable(true, true);
            Log.i(TAG, "unpacked " + asset + " (" + target.length() + " bytes)");
            return true;
        } catch (Exception e) {
            Log.e(TAG, "asset " + asset + ": " + e);
            return false;
        }
    }

    private void stopRuntime() {
        Process p = runtime;
        if (p != null) {
            p.destroy();
            runtime = null;
        }
        // destroy() reaches the runtime itself now (it is our direct child),
        // but a stray from an earlier crash is still ours to kill: two of them
        // draw into the same region and the panel shows both.
        killRuntimes();
    }

    /** Where the installer put the runtime: the one place Android executes. */
    private String runtimePath() {
        return new File(getApplicationInfo().nativeLibraryDir, "libframeosrt.so").getPath();
    }

    /** Every runtime of ours, ours to kill or not. */
    private void killRuntimes() {
        String runtimeCommand = runtimePath();
        File[] entries = new File("/proc").listFiles();
        if (entries == null) return;
        for (File entry : entries) {
            int pid;
            try {
                pid = Integer.parseInt(entry.getName());
            } catch (NumberFormatException notAPid) {
                continue;
            }
            if (pid == android.os.Process.myPid()) continue;
            String command = readSmallFile(new File(entry, "cmdline"));
            // The runtime is the whole command line: one with arguments
            // (runtimeProcess) is a question it answers, and draws nothing.
            if (!runtimeCommand.equals(command)) continue;
            try {
                Os.kill(pid, android.system.OsConstants.SIGKILL);
                Log.w(TAG, "killed a stray runtime " + pid);
            } catch (Exception e) {
                Log.w(TAG, "kill " + pid + ": " + e);
            }
        }
    }

    private static String readSmallFile(File file) {
        try (InputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[4096];
            int got = in.read(buffer);
            if (got <= 0) return null;
            return new String(buffer, 0, got).replace('\0', ' ').trim();
        } catch (Exception e) {
            return null;
        }
    }

    /** How many runtimes of ours are alive right now. */
    private int countRuntimes() {
        int count = 0;
        String runtimeCommand = runtimePath();
        File[] entries = new File("/proc").listFiles();
        if (entries == null) return 0;
        for (File entry : entries) {
            try {
                Integer.parseInt(entry.getName());
            } catch (NumberFormatException notAPid) {
                continue;
            }
            String command = readSmallFile(new File(entry, "cmdline"));
            if (runtimeCommand.equals(command)) count++;
        }
        return count;
    }

    /**
     * Keeps the runtime alive: a runtime that quits on its own `restart` event
     * is simply started again, and a wedged one is caught by silence (its
     * output stops; every render cycle writes a line) or by memory growth on a
     * 1 GB frame with no swap.
     */
    private void watchRuntime() {
        int high = 0;
        while (running) {
            sleep(15000);
            if (!running) return;
            if (!alive(runtime) || countRuntimes() != 1) {
                // A stray runtime (or two of them) is not something to reason
                // about: keep exactly one.
                if (countRuntimes() > 1) Log.w(TAG, "more than one runtime, keeping one");
                high = 0;
                lastLogChangeMs = System.currentTimeMillis();
                startRuntime();
                continue;
            }
            long nowMs = System.currentTimeMillis();
            long size = runtimeBytes;
            if (size != lastLogSize) {
                lastLogSize = size;
                lastLogChangeMs = nowMs;
            } else if (nowMs - lastLogChangeMs > STALL_MS && nowMs > sleepUntilMs) {
                Log.w(TAG, "runtime silent for " + (nowMs - lastLogChangeMs) / 1000 + " s, restarting");
                stopRuntime();
                high = 0;
                lastLogChangeMs = nowMs;
                startRuntime();
                continue;
            }
            long kb = rssKb(runtimePid());
            high = kb > 420000 ? high + 1 : 0;
            if (high >= 2) {
                Log.w(TAG, "runtime wedged at " + kb + " KB, restarting");
                stopRuntime();
                high = 0;
                startRuntime();
            }
        }
    }

    /** The runtime's resident size: it is our child, so /proc is readable. */
    private static long rssKb(int pid) {
        if (pid <= 0) return 0;
        try (BufferedReader in = new BufferedReader(
                new InputStreamReader(new FileInputStream("/proc/" + pid + "/statm")))) {
            String[] parts = in.readLine().trim().split(" ");
            return Long.parseLong(parts[1]) * 4;   // pages, 4 KB each
        } catch (Exception e) {
            return 0;
        }
    }

    @Override protected void onResume() {
        super.onResume();
        // A window boundary may have passed while the frame was away.
        applyNight();
        // Back from Android's settings, where the Home app may have changed.
        if (sheet != null && sheet.isOpen()) panel.refresh();
        if (orientation != null && storedRotate < 0 && orientation.canDetectOrientation()) {
            orientation.enable();
        }
        if (sensorManager != null && gravitySensor != null) {
            sensorManager.registerListener(gravityListener, gravitySensor, SensorManager.SENSOR_DELAY_GAME);
        }
        // The sound another app took while the frame was away is asked back.
        if (sound != null) sound.resumed();
    }

    /** Android's display size was changed: the runtime reads it as it starts. */
    @Override public void onConfigurationChanged(android.content.res.Configuration next) {
        super.onConfigurationChanged(next);
        // The window's lock may have been taken only now: the turn is about it.
        if (storedRotate < 0 && pendingRotate >= 0) applyRotate(pendingRotate);
        if (next.densityDpi == densityDpi) return;
        densityDpi = next.densityDpi;
        startRuntime();
    }

    /** Android's bars come back with a dialog, another app or a key: away again with the focus. */
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) getWindow().getDecorView().setSystemUiVisibility(immersiveFlags());
    }

    @Override protected void onPause() {
        if (orientation != null) orientation.disable();
        if (sensorManager != null) sensorManager.unregisterListener(gravityListener);
        super.onPause();
    }

    // ---------------------------------------------------------- the network

    /** What the panel says about the network: SSID and address, or nothing. */
    String networkState() {
        try {
            ConnectivityManager cm =
                    (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            Network network = cm.getActiveNetwork();
            LinkProperties properties = network == null ? null : cm.getLinkProperties(network);
            if (properties == null) return "offline";
            StringBuilder text = new StringBuilder();
            String ssid = null;
            WifiManager wifi = (WifiManager) getApplicationContext()
                    .getSystemService(Context.WIFI_SERVICE);
            if (wifi != null) {
                WifiInfo info = wifi.getConnectionInfo();
                if (info != null && info.getSSID() != null
                        && !info.getSSID().contains("unknown")) {
                    ssid = info.getSSID().replace("\"", "");
                }
            }
            text.append(ssid == null ? "network" : "wifi ").append(ssid == null ? "" : ssid);
            for (android.net.LinkAddress link : properties.getLinkAddresses()) {
                String host = link.getAddress().getHostAddress();
                if (!host.contains(":")) text.append(' ').append(host);
            }
            return text.toString().trim();
        } catch (Exception e) {
            return "network ?";
        }
    }

    /**
     * The frame page's link, the access key included: what a browser on the
     * same network opens. Empty while the runtime has not started or the
     * frame has no IPv4 address yet.
     */
    String frameUrl() {
        String key = frameAccessKey();
        String host = null;
        try {
            ConnectivityManager cm =
                    (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            Network network = cm.getActiveNetwork();
            LinkProperties properties = network == null ? null : cm.getLinkProperties(network);
            if (properties != null) {
                for (android.net.LinkAddress link : properties.getLinkAddresses()) {
                    String address = link.getAddress().getHostAddress();
                    if (!address.contains(":")) { host = address; break; }
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "no address: " + e);
        }
        if (host == null) return "";
        return "http://" + host + ":8787" + (key.isEmpty() ? "/" : "/c?k=" + key);
    }

    void openWifiSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_WIFI_SETTINGS));
        } catch (Exception e) {
            Log.w(TAG, "wifi settings: " + e);
        }
    }

    // ------------------------------------------------------------ the frame

    /**
     * The picture's memory: an ashmem region this app owns, sized for the panel
     * and mapped here read-only. The runtime inherits the fd and maps the same
     * pages (`FRAMEOS_ANDROID_SHM_FD` in the driver), so a frame is RAM and
     * nothing else: no file to create, chmod or share a path to, and no root.
     */
    private void openFrameMemory() {
        // Two slots, the driver's own count; a turned scene has the panel's
        // pixels either way. The size is the display's, not the default
        // 1280x800 the config starts with: the region is created before the
        // first layout, and a region smaller than the panel is refused by the
        // runtime (left black).
        android.util.DisplayMetrics dm = new android.util.DisplayMetrics();
        // The physical panel, not this activity's window: on a foldable the
        // window can be the folded screen at create time, and a region smaller
        // than the panel is refused by the runtime.
        getWindowManager().getDefaultDisplay().getRealMetrics(dm);
        long panelPixels = (long) Math.max(1, dm.widthPixels) * Math.max(1, dm.heightPixels);
        int bytes = (int) (HEADER_WORDS * 4 + SHM_SLOTS * panelPixels * 2);
        frameBytes = bytes;
        try {
            // The frame's slot number: above anything the framework hands out
            // here, so dup2 leaves it off the close-on-exec list and the
            // runtime inherits it.
            frameFd = 300;
            while (new File("/proc/self/fd/" + frameFd).exists()) frameFd++;
            // The region stays ashmem: a frame is RAM, never a file written to
            // the flash. Java cannot map it on Android 10+ (the MemoryFile
            // reports size 0, and a channel is read-only or write-only), so the
            // mapping is the app's one native call: jni/frameosshm.c.
            frameMemory = new MemoryFile("frameos-frame", bytes);
            // Never purged: a region the system may reclaim under pressure
            // would read back as zeros, and the runtime would be drawing into
            // pages the app no longer shares.
            frameMemory.allowPurging(false);
            FileDescriptor fd = (FileDescriptor) MemoryFile.class
                    .getMethod("getFileDescriptor").invoke(frameMemory);
            Os.dup2(fd, frameFd);
            frameMap = mapFrameRegion(frameFd, bytes);
            if (frameMap == null) throw new java.io.IOException("mapFrameRegion");
            frameMap.order(ByteOrder.LITTLE_ENDIAN);
            Log.i(TAG, "ashmem " + bytes + " bytes, fd " + frameFd);
        } catch (Exception e) {
            Log.w(TAG, "ashmem failed, the runtime falls back to frame.bin: " + e);
            frameMap = null;
            frameFd = -1;
        }
    }

    /**
     * Hands the frame's region to the runtime: the fd travels in SCM_RIGHTS
     * with its size, on a socket of its own so the touch stream stays a stream
     * of lines.
     */
    private void serveShm() {
        LocalSocket asking;
        while ((asking = shmDoor.accept()) != null) {
            try (LocalSocket peer = asking) {
                int region = frameFd;
                if (region < 0) continue;
                FileDescriptor fd = (FileDescriptor) LocalSocket.class
                        .getMethod("getFileDescriptor").invoke(peer);
                int sent = sendFd(fd, region, String.valueOf(frameBytes));
                Log.i(TAG, "frame fd " + region + " -> runtime (" + sent + " bytes)");
            } catch (Throwable e) {
                Log.w(TAG, "shm peer: " + e);
            }
        }
    }

    /**
     * Where the runtime finds this screen: a listening socket on a name there
     * is one of. The name has to go with the screen. Left open by one that was
     * closed (Back twice), it answered the runtime of the next: that drew into
     * the memory of the screen before, and FrameOS opened again was black until
     * Android ended the app.
     */
    private final class Door {
        private final String name;
        private LocalSocket bound;            // owns the socket; `server` borrows it
        private LocalServerSocket server;

        Door(String name) { this.name = name; }

        /** Whoever comes next, waited for; null once this screen is gone. */
        LocalSocket accept() {
            long backoff = 100;
            while (running) {
                LocalServerSocket listening = null;
                try {
                    listening = listen();
                    LocalSocket peer = listening.accept();
                    if (ours(peer)) return peer;
                    Log.w(TAG, "@" + name + ": another app connected, turned away");
                    try { peer.close(); } catch (Exception ignored) { }
                } catch (Exception e) {
                    if (!running) break;
                    // The name is taken: the screen before this one is on its
                    // way out. Or the socket died, and never comes back on its
                    // own: a new one, instead of spinning on a dead fd.
                    Log.w(TAG, "@" + name + ": " + e + ", again in " + backoff + " ms");
                    if (listening != null) close();
                    sleep(backoff);
                    backoff = Math.min(backoff * 2, 10000);
                }
            }
            close();
            return null;
        }

        /**
         * Whether the other end is this app's own process, its runtime. An
         * abstract name has no permissions, and before Android 9 any app on
         * the device may connect to it: one that did was handed the frame's
         * picture, or its touches in the runtime's place.
         */
        private boolean ours(LocalSocket peer) {
            try {
                return peer.getPeerCredentials().getUid() == android.os.Process.myUid();
            } catch (Exception e) {
                return false;
            }
        }

        /** Not LocalServerSocket's own constructor for a name: it leaks its socket when the name is taken. */
        private synchronized LocalServerSocket listen() throws Exception {
            if (server != null) return server;
            LocalSocket socket = new LocalSocket();
            try {
                socket.bind(new LocalSocketAddress(name, LocalSocketAddress.Namespace.ABSTRACT));
                server = new LocalServerSocket(socket.getFileDescriptor());
            } catch (Exception e) {
                try { socket.close(); } catch (Exception ignored) { }
                throw e;
            }
            bound = socket;
            Log.i(TAG, "listening on @" + name);
            return server;
        }

        /** Shut down first: closed alone, the socket and its name stay with the thread that waits in accept. */
        synchronized void close() {
            if (bound == null) return;
            try { Os.shutdown(bound.getFileDescriptor(), android.system.OsConstants.SHUT_RDWR); } catch (Exception ignored) { }
            try { server.close(); } catch (Exception ignored) { }
            try { bound.close(); } catch (Exception ignored) { }
            server = null;
            bound = null;
        }
    }

    private void readLoop() {
        ByteBuffer map = null;
        int headerBytes = HEADER_WORDS * 4;
        int seen = -1;
        long lastReport = System.currentTimeMillis();
        int frames = 0;
        while (running) {
            try {
                if (map == null) {
                    map = mapFrame(headerBytes);
                    if (map == null) { sleep(300); continue; }
                }
                int slotSeq = map.getInt(16);
                // 0 is a region a runtime has just set up and not drawn into
                // yet (it continues a previous count on a restart, so a live
                // picture is never 0). Anything else is a picture to draw:
                // adopting it as "seen" left the panel black when the runtime
                // rendered before this thread mapped (the Moto, 57 ms against
                // ~150), until the scene's next frame — an hour for a clock.
                if (slotSeq == 0 || slotSeq == seen) { sleep(3); continue; }
                int w = map.getInt(4), h = map.getInt(8);
                int rot = map.getInt(24);
                if (w > 0 && h > 0 && (w != width || h != height)) {
                    // Wait for the view to let go of the old picture before
                    // replacing the bitmaps: one it is about to draw would
                    // flash empty. `busy` is cleared under the same lock.
                    boolean busySlot;
                    synchronized (lock) {
                        busySlot = false;
                        for (int i = 0; i < SLOTS; i++) if (busy[i]) busySlot = true;
                        if (!busySlot) {
                            width = w; height = h;
                            newest = -1;
                            lastSlot = -1;
                            for (int i = 0; i < SLOTS; i++) {
                                slots[i] = Bitmap.createBitmap(w, h, Bitmap.Config.RGB_565);
                            }
                        }
                    }
                    if (busySlot) { sleep(2); continue; }
                    if (reloadStartedMs > 0) {
                        Log.i(TAG, "picture " + w + "x" + h + " after " + (System.currentTimeMillis() - reloadStartedMs) + " ms");
                        reloadStartedMs = 0;
                    }
                }
                rotate = rot;
                int slot = slotSeq & 1;
                long slotBytes = (long) width * height * 2;
                ByteBuffer slice = map.duplicate().order(ByteOrder.LITTLE_ENDIAN);
                int start = (int) (headerBytes + slot * slotBytes);
                slice.position(start);
                slice.limit((int) (start + slotBytes));
                int target = -1;
                synchronized (lock) {
                    for (int i = 0; i < SLOTS; i++) {
                        // Never a slot the view may repaint while this copies:
                        // the newest pending one, and the last one it drew.
                        if (!busy[i] && slots[i] != null && i != newest && i != lastSlot) {
                            target = i;
                            break;
                        }
                    }
                    if (target < 0) { sleep(2); continue; }
                    busy[target] = true;
                }
                slots[target].copyPixelsFromBuffer(slice);
                if (System.currentTimeMillis() - lastRotateMs < 3000) logIfUniform(slots[target], w, h, rot);
                synchronized (lock) {
                    newest = target;
                    busy[target] = false;
                    slotRotate[target] = rot;
                }
                seen = slotSeq;
                lastFrameMs = System.currentTimeMillis();
                view.postInvalidateOnAnimation();
                frames++;
            } catch (Exception e) {
                Log.w(TAG, "read failed: " + e);
                map = null;
                sleep(300);
            }
            long now = System.currentTimeMillis();
            if (now - lastReport >= 1000) {
                Log.i(TAG, "fps=" + frames + " touch=" + (out != null)
                        + " rotate=" + rotate + " device=" + deviceRotate);
                lastFps = frames;
                frames = 0;
                lastReport = now;
            }
        }
        closeFrameMemory();
    }

    /** With this screen gone, by the one thread that reads it: 16 MB of a 2560x1600 tablet's each time it is opened. */
    private void closeFrameMemory() {
        int fd = frameFd;
        frameFd = -1;
        if (frameMap != null) unmapFrameRegion(frameMap);
        frameMap = null;
        if (frameMemory != null) frameMemory.close();
        if (fd >= 0) {
            try (android.os.ParcelFileDescriptor closing = android.os.ParcelFileDescriptor.adoptFd(fd)) {
                Log.i(TAG, "frame fd " + fd + " closed");
            } catch (Exception e) {
                Log.w(TAG, "frame fd: " + e);
            }
        }
    }

    /**
     * A frame that is one flat colour after a turn is the grey flash some
     * rotations show; say which it was so the next one can be told apart from
     * an emulator glitch.
     */
    private void logIfUniform(Bitmap frame, int w, int h, int rot) {
        int sx = Math.max(1, w / 12), sy = Math.max(1, h / 12);
        int min = 255, max = 0;
        long sum = 0;
        int n = 0;
        for (int y = 0; y < h; y += sy) {
            for (int x = 0; x < w; x += sx) {
                int p = frame.getPixel(x, y);
                int lum = (((p >> 16) & 255) * 77 + ((p >> 8) & 255) * 150 + (p & 255) * 29) >> 8;
                sum += lum;
                n++;
                if (lum < min) min = lum;
                if (lum > max) max = lum;
            }
        }
        if (max - min < 16) {
            Log.i(TAG, "uniform frame lum=" + (sum / n) + " " + w + "x" + h + " rot=" + rot);
        }
    }

    /**
     * The canvas from `boot/frame.json`: the runtime draws a scene at this size
     * and measures a touch across it, and the app may be showing that canvas
     * enlarged (640x400 on a 1280x800 panel). Read once per connection.
     */
    private void readCanvas() {
        try {
            File file = new File(new File(getFilesDir(), "boot"), "frame.json");
            byte[] raw = new byte[(int) file.length()];
            try (java.io.FileInputStream in = new java.io.FileInputStream(file)) {
                int read = in.read(raw);
                if (read <= 0) return;
                raw = java.util.Arrays.copyOf(raw, read);
            }
            String json = new String(raw, "UTF-8");
            java.util.regex.Matcher w = java.util.regex.Pattern
                    .compile("\"width\"\\s*:\\s*(\\d+)").matcher(json);
            java.util.regex.Matcher h = java.util.regex.Pattern
                    .compile("\"height\"\\s*:\\s*(\\d+)").matcher(json);
            if (w.find() && h.find()) {
                canvasW = Integer.parseInt(w.group(1));
                canvasH = Integer.parseInt(h.group(1));
                Log.i(TAG, "canvas " + canvasW + "x" + canvasH);
            }
        } catch (Exception e) {
            Log.w(TAG, "frame.json size: " + e);
        }
    }

    private ByteBuffer mapFrame(int headerBytes) {
        try {
            ByteBuffer map = frameMap != null
                    ? frameMap.duplicate().order(ByteOrder.LITTLE_ENDIAN)
                    : mapFrameFile(headerBytes);
            if (map == null) return null;
            if (map.getInt(0) != 0x464D5241) return null;  // the driver is not up yet
            width = map.getInt(4);
            height = map.getInt(8);
            Log.i(TAG, "frame " + width + "x" + height + (frameMap != null ? " in ashmem" : " from frame.bin"));
            // The runtime is up (it wrote the file): a fixed angle the first
            // save could not deliver yet is sent now, not left to the backoff.
            // The picture's turn has to match how the frame hangs: a fixed
            // angle from the panel, or the accelerometer in Auto. Checked when
            // the picture first appears too, not only when the sensor moves —
            // a restored or older frame.json can carry a different angle and
            // the frame would simply sit on its side.
            int wanted = storedRotate >= 0 ? storedRotate : deviceRotate;
            if (wanted >= 0 && requestedRotate != wanted && map.getInt(24) != wanted) {
                requestRotate(wanted);
            }
            synchronized (lock) {
                for (int i = 0; i < SLOTS; i++) {
                    if (slots[i] == null || slots[i].getWidth() != width
                            || slots[i].getHeight() != height) {
                        slots[i] = Bitmap.createBitmap(width, height, Bitmap.Config.RGB_565);
                    }
                }
            }
            readCanvas();   // the touch is measured across frame.json's canvas
            return map;
        } catch (Exception e) {
            Log.w(TAG, "map failed: " + e);
            return null;
        }
    }

    /** The stand's fallback: a runtime with no region passed writes a file. */
    private ByteBuffer mapFrameFile(int headerBytes) throws Exception {
        File file = new File(new File(getFilesDir(), "ao"), "frame.bin");
        if (!file.exists() || file.length() < headerBytes) return null;
        RandomAccessFile raf = new RandomAccessFile(file, "r");
        return raf.getChannel()
                .map(FileChannel.MapMode.READ_ONLY, 0, file.length())
                .order(ByteOrder.LITTLE_ENDIAN);
    }

    // ------------------------------------------------------------- the view

    /** The frame to draw: a published one, else the last one that reached the screen. */
    int takeFrameSlot() {
        synchronized (lock) {
            int slot = newest >= 0 ? newest : lastSlot;
            if (slot >= 0) busy[slot] = true;
            return slot;
        }
    }

    Bitmap frameBitmap(int slot) { return slots[slot]; }

    /** The turn that belongs to the picture in `slot`, not the newest header. */
    int frameRotate(int slot) { return slotRotate[slot]; }

    void doneWithSlot(int slot) {
        synchronized (lock) {
            busy[slot] = false;
            if (newest == slot) newest = -1;
        }
    }

    /** Draws the newest frame; a frame leaves `newest` only once it is drawn. */
    static final class Frame extends View {
        private final MainActivity host;
        private final Paint paint = new Paint();

        Frame(MainActivity host) {
            super(host);
            this.host = host;
            setBackgroundColor(Color.BLACK);
            paint.setFilterBitmap(false);
        }

        @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) {
            super.onSizeChanged(w, h, oldw, oldh);
            Log.i(TAG, "size " + oldw + "x" + oldh + " -> " + w + "x" + h);
            // The activity is locked to the panel's natural orientation, so
            // this is only a system-bar edge; repaint what is there.
            postInvalidateOnAnimation();
        }

        @Override public boolean onTouchEvent(MotionEvent event) {
            host.onTouch(event);
            return true;
        }

        @Override protected void onDraw(Canvas canvas) {
            int slot = host.takeFrameSlot();
            if (slot < 0) {
                long now = System.currentTimeMillis();
                if (now - host.lastNoFrameMs > 1000) {
                    host.lastNoFrameMs = now;
                    Log.i(TAG, "draw with no frame");
                }
                return;
            }
            Bitmap frame = host.frameBitmap(slot);
            if (frame == null) {
                host.doneWithSlot(slot);
                return;
            }
            int w = frame.getWidth(), h = frame.getHeight();
            canvas.drawColor(Color.BLACK);
            int cw = canvas.getWidth(), ch = canvas.getHeight();
            int deg = host.frameRotate(slot) % 360;
            // The picture is the scene as it was drawn; the app turns it into
            // the panel. 90 and 270 swap the drawn dimensions, so after the
            // turn it covers the window exactly. Scale both ways: a scene
            // smaller than the panel is enlarged (nearest: no filter).
            int iw = (deg == 90 || deg == 270) ? h : w;
            int ih = (deg == 90 || deg == 270) ? w : h;
            float scale = Math.min(cw / (float) iw, ch / (float) ih);
            float dw = w * scale, dh = h * scale;
            float left = (cw - dw) / 2f, top = (ch - dh) / 2f;
            canvas.save();
            canvas.rotate(deg, cw / 2f, ch / 2f);
            canvas.drawBitmap(frame, null,
                    new Rect(Math.round(left), Math.round(top),
                            Math.round(left + dw), Math.round(top + dh)), paint);
            canvas.restore();
            host.lastSlot = slot;
            host.doneWithSlot(slot);
            if (!host.drawnOnce) {
                host.drawnOnce = true;
                Log.i(TAG, "first frame drawn");
            }
        }
    }

    // ------------------------------------------------------------ the touch

    private synchronized void ensureInput() {
        if (served) return;
        served = true;
        new Thread(this::serveInput, "frame-input").start();
    }

    /**
     * The app owns the socket: it lives in this app's storage with this app's
     * SELinux label, and the runtime dials it. A socket the runtime created
     * would be a `shell_data_file` this app may not connect to.
     */
    private void serveInput() {
        // An abstract socket: no filesystem path, and so no SELinux file label
        // the runtime would have to be allowed to connect to.
        LocalSocket client;
        while ((client = inputDoor.accept()) != null) {
            try {
                driver = client;
                out = client.getOutputStream();
                Log.i(TAG, "driver connected");
                if (sound != null) sound.connected();
                hearDriver(client);
            } catch (Exception e) {
                Log.w(TAG, "driver: " + e);
            }
            out = null;
            driver = null;
            if (sound != null) sound.disconnected();
            try { client.close(); } catch (Exception ignored) { }
        }
    }

    /**
     * What the runtime says back over the touch socket, a line at a time,
     * until it goes away: `s` when somebody pressed Settings on one of its own
     * screens (frameos/app_settings.nim), and what to play and the frame's
     * volume (`P`, `V`: Sound.java, drivers/androidFrame/sound_link.nim).
     */
    private void hearDriver(LocalSocket client) {
        try {
            InputStream in = new java.io.BufferedInputStream(client.getInputStream(), 16384);
            java.io.ByteArrayOutputStream line = new java.io.ByteArrayOutputStream();
            int said;
            while (running && (said = in.read()) >= 0) {
                if (said != '\n') {
                    if (said != '\r') line.write(said);
                    continue;
                }
                String text = line.toString("UTF-8");
                line.reset();
                if (text.equals("s")) runOnUiThread(this::showPanel);
                else if (sound != null) sound.heard(text);
            }
        } catch (Exception e) {
            Log.w(TAG, "driver left: " + e);
        }
    }

    /**
     * Everything the app says to the runtime goes through here, whole: the
     * touches from the UI thread, the accelerometer, and the sound's reports
     * from its own threads. Written and not flushed (see sendTouch).
     */
    boolean writeToRuntime(byte[] bytes) {
        OutputStream stream = out;
        if (stream == null) return false;
        try {
            synchronized (writing) {
                stream.write(bytes);
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "the runtime went: " + e);
            out = null;
            return false;
        }
    }

    /**
     * The window is the panel: it is locked to the natural orientation and
     * never resized, so the finger is already a panel pixel. The runtime turns
     * it into a scene point with the frame's `rotate`. The finger keeps the id
     * Android gave it, so two fingers are two pointers in the scene.
     *
     * Written and not flushed, here and below: the socket has it at once, and
     * Android's flush of a local socket sleeps until the other end has read it,
     * on the thread that draws. Fifty accelerometer readings a second of that
     * were "FrameOS Frame isn't responding" on a slow device.
     */
    void sendTouch(char kind, int index, MotionEvent event) {
        OutputStream stream = out;
        if (stream == null) { ensureInput(); return; }
        int w = view.getWidth(), h = view.getHeight();
        if (w <= 0 || h <= 0) return;
        // A finger that slid off the edge is reported outside the window; it is
        // clamped, never dropped: a dropped up leaves the scene holding a
        // pointer that never lets go.
        float x = Math.max(0, Math.min(w - 1, event.getX(index)));
        float y = Math.max(0, Math.min(h - 1, event.getY(index)));
        // A touch arrives in the view's pixels, and the runtime measures it
        // across the canvas it drew (frame.json's width/height) — that canvas
        // may be half the panel, and the runtime turns it by `rotate` itself.
        // Sending view pixels made every tap in the far half clamp to an edge.
        int cw = canvasW > 0 ? canvasW : w;
        int ch = canvasH > 0 ? canvasH : h;
        int bx = Math.min(cw - 1, (int) (x * cw / w));
        int by = Math.min(ch - 1, (int) (y * ch / h));
        writeToRuntime((kind + " " + event.getPointerId(index) + " " + bx + " " + by + "\n").getBytes());
    }

    /** Every finger up at once: the window lost the touch stream. */
    void sendCancel() {
        writeToRuntime("c\n".getBytes());
    }

    /**
     * The frame's accelerometer to the runtime (docs/accelerometer.md): gravity
     * in thousandths of g along the picture's axes. Android says which way is
     * down as the force on the device (x right, y up, z out of the screen) in
     * m/s²; the scene's y goes down and its z out of the glass, so x and z
     * flip, and the picture's own turn (`rotate`) takes the panel's axes to
     * the scene's. The runtime reads the latest one through frameos.accelerometer().
     */
    /**
     * The accelerometer as the sensor reads it, to the runtime as `a x y z`:
     * the force on the window's axes (x right, y down, z out of the glass), in thousandths of g. Android's y
     * points up, so it is the one axis turned. The runtime does the rest with
     * the ESP32's own rules (fos_motion.c): gravity, the picture's rotation,
     * the tilt, flick, shake and orientation gestures.
     */
    void sendAccelerometer(float x, float y, float z) {
        if (out == null) return;
        if (Float.isNaN(x) || Float.isNaN(y) || Float.isNaN(z)) return;
        // The sensor's axes are the glass's, the picture's are the window's.
        int turn = displayTurn();
        float across = turn == 90 ? -y : turn == 180 ? -x : turn == 270 ? y : x;
        float up = turn == 90 ? x : turn == 180 ? -y : turn == 270 ? -x : y;
        float scale = 1000f / 9.80665f;
        writeToRuntime(("a " + Math.round(across * scale) + " " + Math.round(-up * scale)
                + " " + Math.round(z * scale) + "\n").getBytes());
    }

    void onTouch(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
            case MotionEvent.ACTION_POINTER_DOWN:
                sendTouch('d', event.getActionIndex(), event);
                break;
            case MotionEvent.ACTION_MOVE:
                for (int i = 0; i < event.getPointerCount(); i++) sendTouch('m', i, event);
                break;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_POINTER_UP:
                sendTouch('u', event.getActionIndex(), event);
                break;
            case MotionEvent.ACTION_CANCEL:
                sendCancel();
                break;
            default: break;
        }
    }

    /**
     * A finger held still in the picture's top-left corner for a moment: the panel. Read
     * before any child sees the event, so the same hold opens and closes it and
     * the picture never gets a tap meant for the panel. Nothing is consumed:
     * the touch still reaches the scene, and a hold over the panel's own rows
     * lands on the buttons only if the hold outlasted them.
     */
    private boolean adminGesture(MotionEvent event) {
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            cancelHold();
            if (event.getPointerCount() != 1
                    || !inAdminCorner(event.getX(), event.getY())) return false;
            holdX = event.getX();
            holdY = event.getY();
            holdTask = this::togglePanel;
            view.postDelayed(holdTask, ADMIN_HOLD_MS);
            return false;
        }
        if (action == MotionEvent.ACTION_MOVE) {
            if (holdTask != null) {
                float slop = 40 * getResources().getDisplayMetrics().density;
                float dx = event.getX() - holdX, dy = event.getY() - holdY;
                if (dx * dx + dy * dy > slop * slop) cancelHold();
            }
            return false;
        }
        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL
                || action == MotionEvent.ACTION_POINTER_DOWN) {
            cancelHold();
        }
        return false;
    }

    /** Whether a point of the window is in the corner that is top left as the picture hangs. */
    private boolean inAdminCorner(float x, float y) {
        int turn = pictureTurn();
        if (turn == 90 || turn == 180) x = view.getWidth() - 1 - x;
        if (turn == 180 || turn == 270) y = view.getHeight() - 1 - y;
        // A phone's whole width is not a corner.
        float corner = Math.min(Ui.dp(this, ADMIN_CORNER), Math.min(view.getWidth(), view.getHeight()) / 4f);
        return x < corner && y < corner;
    }

    private void cancelHold() {
        if (holdTask != null) {
            view.removeCallbacks(holdTask);
            holdTask = null;
        }
    }

    // ------------------------------------------------------------- the panel

    void togglePanel() {
        if (sheet.isOpen()) hidePanel(); else showPanel();
    }

    /**
     * How the picture hangs: the angle picked, or the sensor's, and before
     * either (no sensor, or not settled yet) what the runtime drew it at. The
     * window never turns, so the panel and its corner turn by this.
     */
    private int pictureTurn() {
        int turn = storedRotate >= 0 ? storedRotate : deviceRotate;
        return turn >= 0 ? turn : rotate;
    }

    void showPanel() {
        sheet.setTurn(pictureTurn());
        panel.refresh();
        panel.scrollTo(0, 0);
        sheet.setVisibility(View.VISIBLE);
    }

    void hidePanel() {
        sheet.closeOver();
        sheet.setVisibility(View.GONE);
    }

    // ------------------------------------------------------------ the scenes

    void openScenePicker() { sheet.showOver(new ScenePicker(this, false)); }

    void openLayoutPicker() { sheet.showOver(new ScenePicker(this, true)); }

    /** The page over the settings goes, and the settings are read again. */
    void closeOver() {
        if (sheet.closeOver()) panel.refresh();
    }

    // ------------------------------------------------------------- the cloud

    void openCloudLink() { sheet.showOver(new CloudLink(this)); }

    /** The settings were read while the link was still being let go. */
    void cloudUnlinked() { panel.readScenes(); }

    void cloudLinked() {
        closeOver();
        Toast.makeText(this, "Linked to FrameOS Cloud", Toast.LENGTH_LONG).show();
    }

    /**
     * One of the runtime's cloud routes (server/routes/cloud_api_routes.nim):
     * a POST with a body, a GET without. The runtime asks the cloud before it
     * answers, hence the minute.
     */
    JSONObject cloudCall(String path, JSONObject body) throws Exception {
        java.net.HttpURLConnection c = frameRequest(path, 60000);
        // The address a browser would open this frame at: the runtime tells the
        // cloud the Host of this request as where a sign-in comes back to.
        String page = frameUrl();
        if (!page.isEmpty()) c.setRequestProperty("Host", new java.net.URL(page).getAuthority());
        if (body != null) {
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.getOutputStream().write(body.toString().getBytes("UTF-8"));
        }
        int code = answer(c);
        if (code != 200) {
            InputStream error = c.getErrorStream();
            throw new Exception("http " + code + (error == null ? "" : " " + readAll(error)));
        }
        return new JSONObject(readAll(c.getInputStream()));
    }

    // ------------------------------------------------------ installing scenes

    interface Say { void say(String message); }

    private boolean installing;   // the UI thread's

    /**
     * Installs the scenes off the UI thread and then shows them: one by
     * itself, several as the runtime's own list of every scene. `wear`, one
     * of them, one the frame has or null, is the layout they are shown in. `progress` and `failed`
     * are called on the UI thread.
     */
    void installScenes(SceneStore.FrameState frame, List<SceneStore.Scene> picks, SceneStore.Scene wear,
                       Say progress, Say failed) {
        // Two at once would each save the frame's scenes without the other's.
        if (installing) {
            failed.say("The scenes picked before are still being installed.");
            return;
        }
        installing = true;
        new Thread(() -> {
            try {
                SceneStore.Installed installed = SceneStore.install(this, frame, picks, wear,
                        (done, total) -> runOnUiThread(() -> progress.say(done < total
                                ? "Downloading " + (done + 1) + " of " + total + "..."
                                : "Installing...")));
                Log.i(TAG, "installed " + installed.sceneIds.size() + " scenes, " + installed.failed + " failed");
                // The first one picked, and for several the list over it: what
                // the runtime would start with by itself is any of them.
                if (!installed.sceneIds.isEmpty()) {
                    postFrame("/event/setCurrentScene",
                            new JSONObject().put("sceneId", installed.sceneIds.get(0)).toString());
                }
                if (installed.sceneIds.size() > 1) postFrame("/event/sceneSwitcher", "{}");
                runOnUiThread(() -> {
                    installing = false;
                    panel.installDone();
                    hidePanel();
                    if (installed.failed > 0) {
                        Toast.makeText(this, installed.failed == 1 ? "1 scene could not be downloaded"
                                : installed.failed + " scenes could not be downloaded", Toast.LENGTH_LONG).show();
                    }
                });
            } catch (Exception e) {
                Log.w(TAG, "install: " + e);
                String why = e instanceof SceneStore.TooMany
                        ? "Too many scenes were downloaded from here just now. Try again in 15 minutes."
                        : "The scenes could not be installed. Check that this device is on Wi-Fi, then try again.";
                runOnUiThread(() -> {
                    installing = false;
                    failed.say(why);
                });
            }
        }, "frame-install").start();
    }

    /** A layout the frame has, or none, around every scene; then the picture, to see it. */
    void wearLayout(String layoutId, Say failed) {
        new Thread(() -> {
            String problem = null;
            try {
                SceneStore.wear(this, layoutId);
            } catch (Exception e) {
                Log.w(TAG, "layout: " + e);
                problem = "The layout could not be changed. Try again.";
            }
            final String why = problem;
            runOnUiThread(() -> { if (why == null) hidePanel(); else failed.say(why); });
        }, "frame-action").start();
    }

    /** Closes the sheet on the runtime's list of every scene (docs/scene-switcher.md). */
    void showAllScenes() {
        hidePanel();
        new Thread(() -> {
            try {
                // The event is a toggle: where the list shows already, it would close it.
                java.net.HttpURLConnection c = frameRequest("/api/frames/" + frameId() + "/state", 10000);
                boolean shown = answer(c) == 200 && new JSONObject(readAll(c.getInputStream()))
                        .optString("sceneId").equals("system/sceneSwitcher");
                if (!shown) postFrame("/event/sceneSwitcher", "{}");
            } catch (Exception e) {
                Log.w(TAG, "scene list: " + e);
            }
        }, "frame-action").start();
    }

    int storedRotation() { return storedRotate; }

    float brightness() { return prefs.getFloat("brightness", 0.8f); }

    boolean nightOn() { return prefs.getBoolean("nightOn", true); }

    int nightFrom() { return prefs.getInt("nightFrom", 23); }

    int nightTo() { return prefs.getInt("nightTo", 8); }

    boolean keepOn() { return prefs.getBoolean("keepOn", true); }

    void setOrientation(int deg) {
        storedRotate = deg;
        prefs.edit().putInt("rotate", deg).apply();
        if (deg >= 0) {
            if (orientation != null) orientation.disable();
            deviceRotate = deg;
            requestRotate(deg);
        } else if (orientation != null && orientation.canDetectOrientation()) {
            orientation.enable();
            // The sensor speaks up when the angle changes, and the frame may
            // not have moved since: the last one it gave is the angle again.
            if (pendingRotate >= 0) applyRotate(pendingRotate);
        }
        sheet.setTurn(pictureTurn());
        panel.refresh();
    }

    void setBrightness(float value) {
        float level = Math.max(NIGHT_BRIGHTNESS, Math.min(1f, value));
        prefs.edit().putFloat("brightness", level).apply();
        applyBrightness(level);
    }

    void setNightOn(boolean on) {
        prefs.edit().putBoolean("nightOn", on).apply();
        applyNight();
        panel.refresh();
    }

    void setNightFrom(int hour) {
        prefs.edit().putInt("nightFrom", hour).apply();
        applyNight();
    }

    void setNightTo(int hour) {
        prefs.edit().putInt("nightTo", hour).apply();
        applyNight();
    }

    /**
     * The night window, which may cross midnight: the screen at its dimmest
     * inside it, the panel's own brightness outside. It is applied when the
     * state changes, so a hand on the brightness slider is not undone a minute
     * later; the clock only catches the boundary.
     */
    private void applyNight() {
        boolean night = isNight();
        if (night == nightActive) return;
        nightActive = night;
        if (night) {
            // 1/255 is below the panel's setting minimum (10/255 here): the
            // framework applies its minimum, and that is dim enough.
            applyBrightness(NIGHT_BRIGHTNESS);
        } else {
            applyBrightness(brightness());
        }
    }

    private boolean isNight() {
        if (!nightOn()) return false;
        int from = nightFrom(), to = nightTo();
        if (from == to) return false;
        int hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY);
        return from < to ? hour >= from && hour < to : hour >= from || hour < to;
    }

    private void startNightClock() {
        nightHandler = new Handler(Looper.getMainLooper());
        nightTask = () -> {
            applyNight();
            nightHandler.postDelayed(nightTask, NIGHT_TICK_MS);
        };
        nightHandler.postDelayed(nightTask, NIGHT_TICK_MS);
    }

    void setKeepOn(boolean on) {
        prefs.edit().putBoolean("keepOn", on).apply();
        applyKeepOn(on);
        panel.refresh();
    }

    /**
     * The panel's own size, before any turn: what frame.json has to say. The
     * real display, not the window — metrics leave out the status bar (752 of
     * the 800 on a frame that shows one) and the scene would be a strip.
     */
    private int panelWidth() {
        return Math.max(1, realSize().x);
    }

    private int panelHeight() {
        return Math.max(1, realSize().y);
    }

    private android.graphics.Point realSize() {
        android.graphics.Point size = new android.graphics.Point();
        getWindowManager().getDefaultDisplay().getRealSize(size);
        return size;
    }

    private void applyBrightness(float value) {
        WindowManager.LayoutParams attributes = getWindow().getAttributes();
        attributes.screenBrightness = value;
        getWindow().setAttributes(attributes);
    }

    private void applyKeepOn(boolean on) {
        if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    String diagnostics() {
        long age = lastFrameMs == 0 ? -1 : System.currentTimeMillis() - lastFrameMs;
        String fresh = age < 0 ? "no frame yet"
                : "frame " + (age < 2000 ? age + " ms" : (age / 1000) + " s") + " ago";
        String provision = provisionStatus.isEmpty() ? "" : "provisioning " + provisionStatus + "\n";
        return provision + networkState() + "\n"
                + "scene " + width + "x" + height + ", rotate " + rotate + "\n"
                + lastFps + " fps, input " + (out != null ? "connected" : "not connected") + "\n"
                + fresh;
    }

    void redraw() {
        runtimeAction("/reload", "Redraw");
    }

    /**
     * The admin password: frame.json's once the runtime has written it (it is
     * the frame's, and the frame page may have changed it), minted on the first
     * start otherwise, as a Pi's setup script generates one. A constant would be
     * the same password on every frame ever flashed.
     *
     * One thread at a time, and the field only ever holds a whole answer: on a
     * first start the sheet asks for it while the runtime's thread writes
     * frame.json, and an empty one seen halfway went into that file. That is no
     * admin login at all, so no turn of the frame was saved until the app was
     * started again.
     */
    String adminPassword() {
        synchronized (adminPassLock) {
            if (adminPass == null) {
                JSONObject admin = frameConfig().optJSONObject("frameAdminAuth");
                String pass = admin == null ? "" : admin.optString("pass", "");
                if (pass.isEmpty()) pass = prefs.getString("adminPass", "");
                if (pass.isEmpty() || pass.equals(DEFAULT_PASSWORD)) {
                    pass = randomPassword(8);
                    prefs.edit().putString("adminPass", pass).apply();
                }
                adminPass = pass;
            }
            return adminPass;
        }
    }

    /** boot/frame.json as the runtime wrote it; empty when there is none. */
    private JSONObject frameConfig() {
        try {
            File config = new File(getFilesDir(), "boot/frame.json");
            if (!config.isFile()) return new JSONObject();
            return new JSONObject(readText(config));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    /**
     * The QR of a link, drawn by the runtime (utils/qr.nim): a phone scans it
     * and lands on the frame page with the key already in the URL, which is
     * not something to type. Null until the runtime has started.
     */
    Bitmap frameQr(String data) {
        try {
            String cookie = sessionCookie;
            if (cookie == null) {
                cookie = adminLogin();
                if (cookie == null) return null;
                sessionCookie = cookie;
            }
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:8787/api/admin/qr").openConnection();
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setConnectTimeout(3000);
            c.setReadTimeout(5000);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("Cookie", cookie);
            c.getOutputStream().write(("{\"data\":\"" + jsonEscape(data) + "\"}")
                    .getBytes("UTF-8"));
            int code = c.getResponseCode();
            if (code != 200) {
                if (code == 401) sessionCookie = null;
                return null;
            }
            try (InputStream in = c.getInputStream()) {
                return BitmapFactory.decodeStream(in);
            }
        } catch (Exception e) {
            Log.w(TAG, "qr failed: " + e);
            return null;
        }
    }

    private static String jsonEscape(String value) {
        return value.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    /**
     * The frame API's key: the runtime mints one at its first start
     * (frame_access_key.nim) and keeps it in frame.json, so this reads rather
     * than mints. Empty until the runtime has started once.
     */
    String frameAccessKey() {
        return frameConfig().optString("frameAccessKey", "");
    }

    /**
     * Eight characters a person can type off the panel: no i/l/o/0/1 (they
     * read as each other), 30 symbols. The frame's login is rate limited and
     * only reachable on the local network, so this is not a shorter secret
     * than the port, it is one that gets used.
     */
    private static final String PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

    private static String randomPassword(int length) {
        SecureRandom random = new SecureRandom();
        StringBuilder text = new StringBuilder(length);
        for (int i = 0; i < length; i++) {
            text.append(PASSWORD_ALPHABET.charAt(random.nextInt(PASSWORD_ALPHABET.length())));
        }
        return text.toString();
    }

    private static String readText(File file) throws Exception {
        return readAll(new FileInputStream(file));
    }

    void restartRuntime() {
        new Thread(() -> {
            String note;
            try {
                int code = postFrame("/restart", "{}");
                note = code == 200 ? "Restart FrameOS: ok" : "Restart FrameOS refused: http " + code;
            } catch (Exception e) {
                note = "Restart FrameOS failed: " + e;
            }
            for (int i = 0; i < 20 && runtimeAlive(); i++) sleep(500);
            startRuntime();
            final String message = note;
            runOnUiThread(() -> Toast.makeText(this, message, Toast.LENGTH_SHORT).show());
        }, "frame-action").start();
    }

    /** A frame API verb, answered with a toast: the panel stays usable either way. */
    private void runtimeAction(String path, String what) {
        new Thread(() -> {
            String note;
            try {
                int code = postFrame(path, "{}");
                note = code == 200 ? what + ": ok" : what + " refused: http " + code;
            } catch (Exception e) {
                note = what + " failed: " + e;
            }
            final String message = note;
            runOnUiThread(() -> Toast.makeText(this, message, Toast.LENGTH_SHORT).show());
        }, "frame-action").start();
    }

    void openAndroidSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_SETTINGS));
        } catch (Exception e) {
            Log.w(TAG, "android settings: " + e);
        }
    }

    /** A page of the web, in the device's browser; a frame may have none. */
    void openPage(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)));
        } catch (Exception e) {
            Toast.makeText(this, "No browser on this device. The page is " + url, Toast.LENGTH_LONG).show();
        }
    }

    /** The frame is the home screen: this is the way out of it. */
    void leaveFrame() {
        try {
            startActivity(new Intent(Settings.ACTION_HOME_SETTINGS));
        } catch (Exception e) {
            Log.w(TAG, "home settings: " + e);
        }
    }

    /** Whether this app is Android's Home app, the one it starts after a boot. */
    boolean isHomeApp() {
        try {
            android.content.pm.ResolveInfo home = getPackageManager().resolveActivity(
                    new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME),
                    android.content.pm.PackageManager.MATCH_DEFAULT_ONLY);
            return home != null && home.activityInfo != null
                    && getPackageName().equals(home.activityInfo.packageName);
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Back hides the panel. As the home screen it does nothing else, and a
     * frame has no other way out; installed as an ordinary app, two presses in
     * a row leave it (and the runtime goes with it). Either way it says how the
     * settings open, which the picture does not.
     */
    @Override public void onBackPressed() {
        if (sheet != null && sheet.isOpen()) {
            if (sheet.closeOver()) panel.refresh(); else hidePanel();
            return;
        }
        if (launchedAsHome()) {
            Toast.makeText(this, SETTINGS_HINT, Toast.LENGTH_LONG).show();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackAt <= BACK_EXIT_MS) {
            finishAndRemoveTask();
            return;
        }
        lastBackAt = now;
        Toast.makeText(this, "Press Back again to leave FrameOS\n" + SETTINGS_HINT, Toast.LENGTH_SHORT).show();
    }

    /**
     * True when Android started this app as the home screen: the system's
     * intent carries CATEGORY_HOME, a launcher's icon carries LAUNCHER.
     */
    private boolean launchedAsHome() {
        Intent intent = getIntent();
        return intent != null && intent.hasCategory(Intent.CATEGORY_HOME);
    }

    /** The activity is singleTask: a second tap on its icon arrives here. */
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
    }

    // --------------------------------------------------------- the rotation

    /** What Android turned the display by for this window, in degrees: 0 on a
     * tablet made to lie on its side, 90 on a phone, whose glass is upright. */
    private int displayTurn() {
        return getWindowManager().getDefaultDisplay().getRotation() * 90;
    }

    /** The picture's turn in the window, from the turn the glass needs: the
     * display's own is in the window already. */
    static int turnInWindow(int glass, int display) {
        return (glass - display + 360) % 360;
    }

    private static int snap(int degrees) {
        // OrientationEventListener measures the device's turn counter-clockwise;
        // frame.json's `rotate` and Canvas.rotate turn the picture clockwise.
        int r = Math.round(degrees / 90f) * 90;
        return (360 - r) % 360;
    }

    /**
     * A physical angle, once the accelerometer has settled. The window does
     * not rotate: the runtime re-renders the scene at the turned size and the
     * canvas turns the picture, so there is no display animation and no
     * resize.
     */
    private void scheduleRotate(int deg) {
        if (deg == pendingRotate) return;
        pendingRotate = deg;
        if (rotateRunnable != null) view.removeCallbacks(rotateRunnable);
        rotateRunnable = () -> applyRotate(deg);
        view.postDelayed(rotateRunnable, 200);
    }

    private void applyRotate(int glass) {
        int deg = turnInWindow(glass, displayTurn());
        if (deg == deviceRotate) return;
        deviceRotate = deg;
        Log.i(TAG, "device rotated " + deg);
        sheet.setTurn(pictureTurn());
        requestRotate(deg);
    }

    /**
     * Sent as frame.json's `rotate` through the runtime's own frame API: the
     * runtime writes the config atomically (as root; the app may not create a
     * file in the boot directory under SELinux) and reloads itself. `width`
     * and `height` stay the panel's, so the driver's panel hint stays true.
     */
    private void requestRotate(int deg) {
        new Thread(() -> {
            boolean ok;
            synchronized (rotateLock) {
                if (deg != deviceRotate) return; // a newer angle is in flight
                requestedRotate = deg;
                ok = saveRotate(deg);
            }
            if (ok) {
                retrySeconds = 3;
                return;
            }
            if (requestedRotate == deg) requestedRotate = -1;
            if (deg == deviceRotate) {
                // The runtime may still be starting (the app is the launcher
                // and comes up first); keep the physical angle as the truth.
                int delay = retrySeconds;
                retrySeconds = Math.min(retrySeconds * 2, 60);
                view.postDelayed(() -> { if (deg == deviceRotate) requestRotate(deg); }, delay * 1000L);
            }
        }, "frame-rotate").start();
    }

    private boolean saveRotate(int deg) {
        reloadStartedMs = System.currentTimeMillis();
        try {
            int code = postFrame("", "{\"rotate\":" + deg + "}");
            if (code == 200) {
                lastRotateMs = System.currentTimeMillis();
                Log.i(TAG, "rotate " + deg + ": http 200");
                return true;
            }
            reloadStartedMs = 0;
            Log.w(TAG, "rotate " + deg + " refused: http " + code);
            return false;
        } catch (Exception e) {
            reloadStartedMs = 0;
            Log.w(TAG, "rotate failed: " + e);
            return false;
        }
    }

    /**
     * A POST to the runtime's frame API for the frame it reports. 0 when the
     * admin login itself failed, which is what a runtime still starting looks
     * like: the caller has its own retry.
     */
    int postFrame(String suffix, String body) throws Exception {
        String cookie = session();
        if (cookie == null) return 0;
        String id = frameId();
        int code = post("http://127.0.0.1:8787/api/frames/"
                + URLEncoder.encode(id, "UTF-8").replace("+", "%20") + suffix, body, cookie);
        if (code == 401) sessionCookie = null;
        return code;
    }

    /**
     * The admin session, made when there is none; null when the login failed.
     * One that was refused is not tried again for a minute: the runtime takes
     * ten logins in five minutes from here, and the sheet asks every second.
     */
    private String session() {
        String cookie = sessionCookie;
        if (cookie == null) {
            if (loginRefused()) return null;
            cookie = adminLogin();
            sessionCookie = cookie;
        }
        return cookie;
    }

    /** The runtime turned this app's login down just now: another password, or password login switched off. */
    boolean loginRefused() {
        return android.os.SystemClock.elapsedRealtime() - loginRefusedAt < LOGIN_PAUSE_MS;
    }

    /**
     * A request to the runtime's own API with the admin session, not yet sent:
     * the caller may make it a POST, and asks `answer` for the status.
     */
    java.net.HttpURLConnection frameRequest(String path, int readTimeoutMs) throws Exception {
        String cookie = session();
        if (cookie == null) throw new Exception("no admin session");
        java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                new java.net.URL("http://127.0.0.1:8787" + path).openConnection();
        c.setConnectTimeout(3000);
        c.setReadTimeout(readTimeoutMs);
        c.setRequestProperty("Cookie", cookie);
        return c;
    }

    /** The status of a frameRequest. A session the runtime no longer knows is dropped: the next one logs in. */
    int answer(java.net.HttpURLConnection c) throws Exception {
        int code = c.getResponseCode();
        if (code == 401) sessionCookie = null;
        return code;
    }

    /**
     * The runtime's one frame; its id names the save route. Asked once, and
     * read in a stream no further than the id: the answer carries every scene
     * on the frame, and each turn of the device asks.
     */
    synchronized String frameId() throws Exception {
        if (frameId != null) return frameId;
        java.net.HttpURLConnection c = frameRequest("/api/frames", 10000);
        int code = answer(c);
        if (code != 200) throw new Exception("http " + code);
        try (android.util.JsonReader json = new android.util.JsonReader(
                new java.io.InputStreamReader(c.getInputStream(), "UTF-8"))) {
            json.beginObject();
            while (json.hasNext()) {
                if (!json.nextName().equals("frames")) { json.skipValue(); continue; }
                json.beginArray();
                json.beginObject();
                while (json.hasNext()) {
                    if (json.nextName().equals("id")) return frameId = json.nextString();
                    json.skipValue();
                }
            }
        }
        throw new Exception("the runtime has no frame");
    }

    /** The frame's own admin login; null when it refused (401, 429). */
    private String adminLogin() {
        String tried = adminPassword();
        String cookie = adminLogin(tried);
        if (cookie != null || !loginRefused()) return cookie;
        // Changed on the frame page since it was read: frame.json has the new one.
        synchronized (adminPassLock) { adminPass = null; }
        String now = adminPassword();
        return now.equals(tried) ? null : adminLogin(now);
    }

    private String adminLogin(String password) {
        try {
            java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                    new java.net.URL("http://127.0.0.1:8787/api/admin/login").openConnection();
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setConnectTimeout(3000);
            c.setReadTimeout(5000);
            c.setRequestProperty("Content-Type", "application/json");
            c.getOutputStream().write(("{\"username\":\"" + ADMIN_USER + "\",\"password\":\"" + jsonEscape(password) + "\"}")
                    .getBytes("UTF-8"));
            int code = c.getResponseCode();
            String setCookie = c.getHeaderField("Set-Cookie");
            if (code == 200 && setCookie != null) {
                loginRefusedAt = -LOGIN_PAUSE_MS;
                Log.i(TAG, "admin session ok");
                return setCookie.split(";", 2)[0];
            }
            loginRefusedAt = android.os.SystemClock.elapsedRealtime();
            Log.w(TAG, "admin login refused: http " + code);
            return null;
        } catch (Exception e) {
            Log.w(TAG, "admin login failed: " + e);
            return null;
        }
    }

    private static String readAll(InputStream stream) throws Exception {
        try (InputStream in = stream) {
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) > 0) body.write(buffer, 0, read);
            return body.toString("UTF-8");
        }
    }

    private int post(String url, String body, String cookie) throws Exception {
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setConnectTimeout(3000);
        c.setReadTimeout(5000);
        c.setRequestProperty("Content-Type", "application/json");
        if (cookie != null) c.setRequestProperty("Cookie", cookie);
        c.getOutputStream().write(body.getBytes("UTF-8"));
        return c.getResponseCode();
    }

    private static int immersiveFlags() {
        return View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                // The content is laid out under the bars too, so a moment with
                // them showing never shrinks the area the picture covers.
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }

    @Override protected void onDestroy() {
        running = false;
        if (nightHandler != null) nightHandler.removeCallbacks(nightTask);
        // This screen's own runtime, finishing or not: the next screen starts
        // one for itself, and may have by now.
        Process own = runtime;
        if (own != null) own.destroy();
        if (orientation != null) orientation.disable();
        // Shut down, not closed: a close leaves hearDriver waiting on it, and
        // the runtime talking to an activity that is gone.
        LocalSocket client = driver;
        if (client != null) {
            try { client.shutdownInput(); } catch (Exception ignored) { }
            try { client.shutdownOutput(); } catch (Exception ignored) { }
        }
        inputDoor.close();
        shmDoor.close();
        if (sound != null) sound.release();
        super.onDestroy();
    }
}
