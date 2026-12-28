package net.frameos.frame;

import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TextView;

/**
 * The panel's own settings, drawn over the picture: what the Android side
 * knows and the runtime does not. It is opened and closed by a hold in the
 * top-left corner (see MainActivity.adminGesture), and by nothing else, so a
 * scene never shows a way into it: the first thing on it is how to come back.
 * A frame with no scenes yet is offered some right below (ScenePicker), and
 * one no plane holds is offered a link to FrameOS Cloud (CloudLink).
 *
 * The rest are the settings the app owns. What the runtime owns is asked of it
 * through its API on localhost.
 */
final class Panel extends ScrollView {
    private static final int ACCENT = Ui.ACCENT;
    private static final int BUTTON = Ui.BUTTON;
    private static final int TEXT = Ui.TEXT;
    private static final int MUTED = Ui.MUTED;
    /** Auto, then the frame.json rotates the runtime already uses. */
    private static final int[] ANGLES = {-1, 0, 90, 180, 270};
    private static final String[] LABELS = {"Auto", "0\u00b0", "90\u00b0", "180\u00b0", "270\u00b0"};

    private static final String PRIVACY = "https://cloud.frameos.net/legal/privacy";
    private static final String TERMS = "https://cloud.frameos.net/legal/terms";

    private final MainActivity host;
    private final Button[] angleButtons = new Button[ANGLES.length];
    private final SeekBar brightness;
    // A Button, not a Switch: the theme these frames run has no switch thumb
    // drawable, so a Switch lays out 22 px tall with nothing to tap.
    private final Button keepOn;
    private final Button atBoot;
    // Night dimming: on or off, and the hours it covers (whole hours, the
    // window may cross midnight). Two bars, as the brightness one.
    private final Button nightOn;
    private final SeekBar nightFrom, nightTo;
    private final TextView nightFromText, nightToText;
    private final TextView diagnostics;
    private final TextView credentials;
    private final ImageView qr;
    private final TextView title;
    private final LinearLayout scenes;    // the scenes, filled by showScenes
    private final LinearLayout cloud;     // the link to FrameOS Cloud, filled by showCloud
    private SceneStore.FrameState frame;  // null until the runtime has answered
    private boolean stale = true;         // until it has answered since the sheet was opened
    private boolean reading, readAgain, installing;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            diagnostics.setText(host.diagnostics());
            // A first start opens this before the runtime is up, and a session
            // can have run out: ask until it answers.
            if (stale) readScenes();
            postDelayed(this, 1000);
        }
    };

    Panel(MainActivity host) {
        super(host);
        this.host = host;
        setFillViewport(true);

        LinearLayout body = new LinearLayout(host);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(40), dp(24), dp(40), dp(24));
        // The page takes the focus itself: the login below is text to select,
        // and Android gave it the focus and scrolled the page down to it, past
        // the words on how to open this again.
        body.setFocusable(true);
        body.setFocusableInTouchMode(true);
        addView(body, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout header = row();
        title = text("Settings", 26, TEXT);
        title.setTypeface(null, Typeface.BOLD);
        header.addView(title, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        Button done = button("Done", v -> host.hidePanel());
        done.setLayoutParams(new LinearLayout.LayoutParams(dp(140), LinearLayout.LayoutParams.WRAP_CONTENT));
        header.addView(done);
        body.addView(header);

        body.addView(notice());
        scenes = new LinearLayout(host);
        scenes.setOrientation(LinearLayout.VERTICAL);
        body.addView(scenes);
        cloud = new LinearLayout(host);
        cloud.setOrientation(LinearLayout.VERTICAL);
        body.addView(cloud);

        body.addView(text("Orientation", 18, TEXT));
        body.addView(text("Auto follows the sensor. A fixed angle turns the picture: pick one for a frame hung on its side.",
                13, MUTED));
        LinearLayout angles = row();
        for (int i = 0; i < ANGLES.length; i++) {
            final int deg = ANGLES[i];
            angleButtons[i] = button(LABELS[i], v -> host.setOrientation(deg));
            angles.addView(angleButtons[i]);
        }
        body.addView(angles);

        body.addView(text("Brightness in the day", 18, TEXT));
        brightness = new SeekBar(host);
        brightness.setMax(95);
        brightness.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                host.setBrightness(0.05f + progress / 100f);
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { }
            @Override public void onStopTrackingTouch(SeekBar bar) { }
        });
        body.addView(brightness);

        body.addView(text("Night", 18, TEXT));
        body.addView(text("Between these hours the screen is at its dimmest. The brightness above is the day level.",
                13, MUTED));
        nightOn = button("", v -> host.setNightOn(!host.nightOn()));
        nightOn.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        body.addView(nightOn);
        nightFromText = text("", 14, TEXT);
        body.addView(nightFromText);
        nightFrom = hourBar(host.nightFrom(), nightFromText, "Dim from ", hour -> host.setNightFrom(hour));
        body.addView(nightFrom);
        nightToText = text("", 14, TEXT);
        body.addView(nightToText);
        nightTo = hourBar(host.nightTo(), nightToText, "Dim until ", hour -> host.setNightTo(hour));
        body.addView(nightTo);

        keepOn = button("", v -> host.setKeepOn(!host.keepOn()));
        keepOn.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        body.addView(keepOn);

        body.addView(text("Start with the device", 18, TEXT));
        body.addView(text("Android starts its Home app after a restart, so FrameOS Frame comes up by itself only while it is the Home app. This opens Android's own choice.",
                13, MUTED));
        atBoot = button("", v -> host.leaveFrame());
        atBoot.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        body.addView(atBoot);

        body.addView(text("Sign in", 18, TEXT));
        body.addView(text("The frame page and its scene API ask for the key below. The admin login opens the frame page's own settings.",
                13, MUTED));
        credentials = text("", 14, TEXT);
        credentials.setTypeface(Typeface.MONOSPACE);
        credentials.setTextIsSelectable(true);
        body.addView(credentials);
        qr = new ImageView(host);
        qr.setAdjustViewBounds(true);
        LinearLayout.LayoutParams qrParams = new LinearLayout.LayoutParams(dp(220), dp(220));
        qrParams.setMargins(0, dp(8), 0, 0);
        body.addView(qr, qrParams);

        // Nothing in Google Play's build, which Play updates.
        View updates = Updates.section(host);
        if (updates != null) body.addView(updates);

        body.addView(text("Status", 18, TEXT));
        diagnostics = text("", 14, MUTED);
        diagnostics.setTypeface(Typeface.MONOSPACE);
        body.addView(diagnostics);

        LinearLayout actions = row();
        actions.addView(button("Redraw", v -> host.redraw()));
        actions.addView(button("Restart FrameOS", v -> host.restartRuntime()));
        body.addView(actions);

        LinearLayout system = row();
        system.addView(button("Network", v -> host.openWifiSettings()));
        system.addView(button("Android settings", v -> host.openAndroidSettings()));
        system.addView(button("Leave the frame", v -> host.leaveFrame()));
        body.addView(system);

        body.addView(text("About", 18, TEXT));
        body.addView(text("What this app sends, and to whom: " + PRIVACY, 13, MUTED));
        LinearLayout about = row();
        about.addView(button("Privacy policy", v -> host.openPage(PRIVACY)));
        about.addView(button("Terms", v -> host.openPage(TERMS)));
        body.addView(about);
    }

    /** How to come back here, said where it is read first, with the corner drawn. */
    private View notice() {
        LinearLayout box = row();
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(16), dp(12), dp(16), dp(12));
        GradientDrawable look = background(0xFF14233F);
        look.setStroke(dp(1), ACCENT);
        box.setBackground(look);
        ((LinearLayout.LayoutParams) box.getLayoutParams()).setMargins(0, dp(10), 0, dp(10));
        box.addView(new Corner(), new LinearLayout.LayoutParams(dp(56), dp(38)));
        LinearLayout words = new LinearLayout(host);
        words.setOrientation(LinearLayout.VERTICAL);
        words.setPadding(dp(16), 0, 0, 0);
        TextView how = text("To open this page again, hold a finger in the top-left corner for a second.", 16, TEXT);
        how.setTypeface(null, Typeface.BOLD);
        how.setPadding(0, 0, 0, dp(2));
        words.addView(how);
        TextView more = text("The same hold closes it. The picture keeps running behind it.", 13, MUTED);
        more.setPadding(0, 0, 0, 0);
        words.addView(more);
        box.addView(words, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        return box;
    }

    /** A screen with its top-left corner lit. */
    private final class Corner extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

        Corner() { super(host); }

        @Override protected void onDraw(Canvas canvas) {
            float line = dp(2), w = getWidth(), h = getHeight();
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(line);
            paint.setColor(MUTED);
            canvas.drawRoundRect(line, line, w - line, h - line, dp(5), dp(5), paint);
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(0x662F6FEB);
            canvas.drawCircle(dp(12), dp(12), dp(10), paint);
            paint.setColor(0xFFFFFFFF);
            canvas.drawCircle(dp(12), dp(12), dp(4), paint);
        }
    }

    // ------------------------------------------------------------- the scenes

    /** Asks the runtime what is on the frame, off the UI thread. */
    void readScenes() {
        stale = true;
        readAgain = reading;   // what is being read may be from before the change asked about
        if (reading || installing) return;
        reading = true;
        new Thread(() -> {
            SceneStore.FrameState read = null;
            try {
                read = SceneStore.readFrame(host);
            } catch (Exception e) {
                // Still starting, or restarting: the tick asks again.
            }
            final SceneStore.FrameState state = read;
            host.runOnUiThread(() -> {
                reading = false;
                if (readAgain) { readScenes(); return; }
                if (installing) return;
                if (state == null) {
                    if (host.loginRefused()) frame = null;
                    if (frame == null) {
                        showScenes();
                        showCloud();
                    }
                    return;
                }
                stale = false;
                // The key in the frame page's address is the runtime's, made at its first start.
                if (frame == null) showLink();
                frame = state;
                showScenes();
                showCloud();
            });
        }, "frame-scenes").start();
    }

    private void showScenes() {
        boolean none = frame != null && frame.scenes == 0 && frame.installsHere();
        title.setText(none ? "Welcome to FrameOS" : "Settings");
        scenes.removeAllViews();
        scenes.addView(text(none ? "Start with some scenes" : "Scenes", 18, TEXT));
        if (frame == null) {
            scenes.addView(text(host.loginRefused()
                    ? "FrameOS did not accept this page's sign-in, so its scenes cannot be shown here. Signing in with its admin password may be turned off."
                    : "FrameOS is starting...", 13, MUTED));
            return;
        }
        LinearLayout buttons = row();
        if (none) {
            scenes.addView(text("A scene is what the frame shows: a clock, the weather, a game, your photos. This frame has none yet.",
                    13, MUTED));
            buttons.addView(accent(button("Choose scenes", v -> host.openScenePicker())));
            buttons.addView(button("Just the Scene store", v -> installStore()));
            scenes.addView(buttons);
            scenes.addView(text("The Scene store is a scene too. With it on the frame you can look around and install the others later.",
                    13, MUTED));
            return;
        }
        String count = frame.scenes == 0 ? "No scenes installed yet."
                : frame.scenes == 1 ? "1 scene installed." : frame.scenes + " scenes installed.";
        if (frame.plane.equals("backend")) count += " This frame's scenes come from its FrameOS backend.";
        else if (frame.plane.equals("cloud")) count += " This frame's scenes come from FrameOS Cloud.";
        else if (frame.locked) count += " Installing on the frame is turned off in its settings.";
        scenes.addView(text(count, 13, MUTED));
        if (frame.scenes > 0) buttons.addView(button("Show all scenes", v -> host.showAllScenes()));
        if (frame.installsHere()) buttons.addView(button("Install more", v -> host.openScenePicker()));
        scenes.addView(buttons);
        // Whose scenes a plane keeps, it keeps their layout too.
        if (frame.installsHere()) showLayout();
    }

    private void showLayout() {
        String name = frame.layoutName();
        scenes.addView(text("Layout", 18, TEXT));
        scenes.addView(text(name.isEmpty()
                ? "Each scene fills the whole screen. A layout puts a bar with the time over them, or opens them in windows like a desktop."
                : "Scenes are shown in " + name + ".", 13, MUTED));
        LinearLayout buttons = row();
        buttons.addView(button("Choose layouts", v -> host.openLayoutPicker()));
        scenes.addView(buttons);
    }

    /** Nothing here for a backend's frame: it has one plane at a time. */
    private void showCloud() {
        cloud.removeAllViews();
        if (frame == null || !(frame.linked || frame.canLink())) return;
        cloud.addView(text("FrameOS Cloud", 18, TEXT));
        if (frame.linked) {
            cloud.addView(text("Linked to FrameOS Cloud" + (frame.account.isEmpty() ? "." : " as " + frame.account + "."),
                    13, MUTED));
            return;
        }
        cloud.addView(text("Look after this frame from your phone or computer: install scenes, change settings and see what it shows.",
                13, MUTED));
        LinearLayout buttons = row();
        buttons.addView(button("Link to cloud", v -> host.openCloudLink()));
        cloud.addView(buttons);
    }

    private Button accent(Button button) {
        button.setBackground(background(ACCENT));
        return button;
    }

    /** The Scene store scene alone, from its button: no list to go through. */
    private void installStore() {
        if (installing) return;
        installing = true;
        scenes.removeAllViews();
        scenes.addView(text("Start with some scenes", 18, TEXT));
        TextView status = text("Installing the Scene store...", 13, MUTED);
        scenes.addView(status);
        SceneStore.FrameState state = frame;
        new Thread(() -> {
            SceneStore.Scene found = null, around = null;
            try {
                SceneStore.Listing listing = SceneStore.listing(state);
                found = SceneStore.storeScene(listing);
                around = listing.defaultLayout();
            } catch (Exception e) {
                android.util.Log.w("FrameOSFrame", "scene store: " + e);
            }
            final SceneStore.Scene store = found, layout = around;
            host.runOnUiThread(() -> {
                if (store == null) {
                    storeFailed("The scene store could not be reached. Check that this device is on Wi-Fi, then try again.");
                    return;
                }
                host.installScenes(state, layout == null ? java.util.Collections.singletonList(store)
                        : java.util.Arrays.asList(store, layout), layout, status::setText, this::storeFailed);
            });
        }, "frame-store").start();
    }

    /** The scenes are on the frame: the next look reads them again. */
    void installDone() {
        installing = false;
        frame = null;
        stale = true;
    }

    private void storeFailed(String why) {
        installing = false;
        showScenes();
        scenes.addView(text(why, 14, 0xFFFFB4A9));
    }

    /** Puts the controls where the app's own state is, then refreshes the status. */
    void refresh() {
        showLink();
        showScenes();
        showCloud();
        readScenes();
        int current = host.storedRotation();
        for (int i = 0; i < ANGLES.length; i++) {
            angleButtons[i].setBackground(background(ANGLES[i] == current ? ACCENT : BUTTON));
        }
        brightness.setProgress(Math.round((host.brightness() - 0.05f) * 100f));
        nightOn.setText("Night dimming: " + (host.nightOn() ? "On" : "Off"));
        nightOn.setBackground(background(host.nightOn() ? ACCENT : BUTTON));
        nightFrom.setProgress(host.nightFrom());
        nightTo.setProgress(host.nightTo());
        nightFromText.setText("Dim from " + hourText(host.nightFrom()));
        nightToText.setText("Dim until " + hourText(host.nightTo()));
        keepOn.setText("Keep the screen on: " + (host.keepOn() ? "On" : "Off"));
        keepOn.setBackground(background(host.keepOn() ? ACCENT : BUTTON));
        boolean home = host.isHomeApp();
        atBoot.setText(home ? "Starts with the device: On" : "Starts with the device: Off. Choose FrameOS Frame as Home app");
        atBoot.setBackground(background(home ? ACCENT : BUTTON));
        diagnostics.setText(host.diagnostics());
    }

    /** The frame page's address with its key, as text and as a QR code. */
    private void showLink() {
        String link = host.frameUrl();
        credentials.setText("Page: " + (link.isEmpty() ? "(no address yet)" : link)
                + "\nAdmin: " + MainActivity.ADMIN_USER + " / " + host.adminPassword());
        qr.setImageBitmap(null);
        qr.setVisibility(View.GONE);
        if (!link.isEmpty()) {
            // The runtime draws it; the request is a network call to this
            // device's own server, so it does not run on the UI thread.
            new Thread(() -> {
                android.graphics.Bitmap bitmap = host.frameQr(link);
                host.runOnUiThread(() -> {
                    qr.setImageBitmap(bitmap);
                    qr.setVisibility(bitmap == null ? View.GONE : View.VISIBLE);
                });
            }, "frame-qr").start();
        }
    }

    @Override protected void onVisibilityChanged(View changed, int visibility) {
        super.onVisibilityChanged(changed, visibility);
        // The sheet around this is what opens and closes, and a page over it hides it.
        removeCallbacks(tick);
        if (isShown()) post(tick);
    }

    /** A bar picking an hour of the day, with the label saying which. */
    private SeekBar hourBar(int hour, TextView label, String prefix, HourSetter setter) {
        label.setText(prefix + hourText(hour));
        SeekBar bar = new SeekBar(host);
        bar.setMax(23);
        bar.setProgress(hour);
        bar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar b, int progress, boolean fromUser) {
                label.setText(prefix + hourText(progress));
                if (fromUser) setter.set(progress);
            }
            @Override public void onStartTrackingTouch(SeekBar b) { }
            @Override public void onStopTrackingTouch(SeekBar b) { }
        });
        return bar;
    }

    private static String hourText(int hour) {
        return (hour < 10 ? "0" : "") + hour + ":00";
    }

    private interface HourSetter {
        void set(int hour);
    }

    private LinearLayout row() { return Ui.row(host); }

    private TextView text(String value, int sp, int color) { return Ui.text(host, value, sp, color); }

    private Button button(String label, View.OnClickListener onClick) { return Ui.button(host, label, onClick); }

    private GradientDrawable background(int color) { return Ui.background(host, color); }

    private int dp(float value) { return Ui.dp(host, value); }
}
