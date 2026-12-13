package net.frameos.frame;

import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.util.TypedValue;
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
 * knows and the runtime does not. It is opened and closed by a four-finger
 * tap (see MainActivity.adminGesture), and by nothing else, so a scene never
 * shows a way into it.
 *
 * Only the settings the app owns live here. The runtime's own frame page
 * (rotation, scale, Wi-Fi, restart) is built for a Linux frame and is not
 * reachable on Android; the two actions that still make sense here go
 * through the runtime's frame API on localhost.
 */
final class Panel extends ScrollView {
    private static final int ACCENT = 0xFF2F6FEB;
    private static final int BUTTON = 0xFF2A2A2E;
    private static final int TEXT = 0xFFECECEC;
    private static final int MUTED = 0xFF9A9A9A;
    /** Auto, then the frame.json rotates the runtime already uses. */
    private static final int[] ANGLES = {-1, 0, 90, 180, 270};
    private static final String[] LABELS = {"Auto", "0\u00b0", "90\u00b0", "180\u00b0", "270\u00b0"};

    private final MainActivity host;
    private final Button[] angleButtons = new Button[ANGLES.length];
    private final SeekBar brightness;
    // A Button, not a Switch: the theme these frames run has no switch thumb
    // drawable, so a Switch lays out 22 px tall with nothing to tap.
    private final Button keepOn;
    // Night dimming: on or off, and the hours it covers (whole hours, the
    // window may cross midnight). Two bars, as the brightness one.
    private final Button nightOn;
    private final SeekBar nightFrom, nightTo;
    private final TextView nightFromText, nightToText;
    private final TextView diagnostics;
    private final TextView credentials;
    private final ImageView qr;
    private int turn;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            diagnostics.setText(host.diagnostics());
            postDelayed(this, 1000);
        }
    };

    Panel(MainActivity host) {
        super(host);
        this.host = host;
        setBackgroundColor(0xF2000000);
        setFillViewport(true);

        LinearLayout body = new LinearLayout(host);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(40), dp(24), dp(40), dp(24));
        addView(body, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout header = row();
        TextView title = text("Panel", 26, TEXT);
        title.setTypeface(null, Typeface.BOLD);
        header.addView(title, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
        Button done = button("Done", v -> host.hidePanel());
        done.setLayoutParams(new LinearLayout.LayoutParams(dp(140), LinearLayout.LayoutParams.WRAP_CONTENT));
        header.addView(done);
        body.addView(header);

        body.addView(text("Hold a finger in the top-left corner to open and close this panel. The picture keeps running behind it.",
                14, MUTED));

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
    }

    /**
     * Turns the sheet as the picture is turned (degrees clockwise, the canvas's
     * own direction). The window is locked to the panel, so nothing else would:
     * on a frame hung upright the sheet lay on its side. Touches follow, the
     * framework maps them through the view's rotation.
     */
    void setTurn(int degrees) {
        if (degrees == turn) return;
        turn = degrees;
        setRotation(degrees);
        requestLayout();
    }

    /** A quarter turn lays the sheet out as wide as the window is tall. */
    @Override protected void onMeasure(int widthSpec, int heightSpec) {
        boolean quarter = turn % 180 != 0;
        super.onMeasure(quarter ? heightSpec : widthSpec, quarter ? widthSpec : heightSpec);
    }

    /** Puts the controls where the app's own state is, then refreshes the status. */
    void refresh() {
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
        diagnostics.setText(host.diagnostics());
    }

    @Override protected void onVisibilityChanged(View changed, int visibility) {
        super.onVisibilityChanged(changed, visibility);
        if (changed != this) return;
        removeCallbacks(tick);
        if (visibility == View.VISIBLE) post(tick);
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

    private LinearLayout row() {
        LinearLayout row = new LinearLayout(host);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return row;
    }

    private TextView text(String value, int sp, int color) {
        TextView view = new TextView(host);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        view.setPadding(0, dp(6), 0, dp(6));
        return view;
    }

    private Button button(String label, View.OnClickListener onClick) {
        Button button = new Button(host);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        button.setTextColor(0xFFFFFFFF);
        button.setBackground(background(BUTTON));
        button.setOnClickListener(onClick);
        button.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1);
        params.setMargins(dp(4), dp(4), dp(4), dp(4));
        button.setLayoutParams(params);
        return button;
    }

    private GradientDrawable background(int color) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(10));
        return drawable;
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
