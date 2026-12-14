package net.frameos.frame;

import android.graphics.Bitmap;
import android.graphics.Typeface;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * "Link to cloud": the runtime's own link code (docs/cloud-frames.md "B. Link
 * code on the device"), asked for through its admin API as its admin page asks,
 * with the code and its QR shown here. A page over the settings (Sheet.showOver).
 *
 * A code is proof of being at the frame, so it lives only while this page is
 * up: leaving it ends a link nobody has approved, never one that was made
 * (docs/scene-settings.md "Connecting the frame").
 */
final class CloudLink extends LinearLayout {
    private static final String TAG = "FrameOSFrame";
    // What the frame's admin page asks for: the frame managed from the cloud,
    // its logs and metrics, and signing in to it with the cloud account.
    private static final String[] SCOPES = {
            "frame:link", "frame:managed", "telemetry:logs", "telemetry:metrics", "auth:login"};
    private static final int ENROLL_SECONDS = 45;

    private final MainActivity host;
    private final LinearLayout body;
    private volatile boolean closed;

    CloudLink(MainActivity host) {
        super(host);
        this.host = host;
        setOrientation(VERTICAL);
        setClickable(true);   // a tap beside the code is not the settings' below
        int side = Ui.dp(host, 24);

        LinearLayout header = Ui.row(host);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(side, Ui.dp(host, 16), side, Ui.dp(host, 8));
        Button back = Ui.button(host, "Cancel", v -> host.closeOver());
        back.setLayoutParams(new LayoutParams(Ui.dp(host, 110), LayoutParams.WRAP_CONTENT));
        header.addView(back);
        TextView title = Ui.text(host, "Link to cloud", 22, Ui.TEXT);
        title.setTypeface(null, Typeface.BOLD);
        title.setPadding(Ui.dp(host, 16), 0, 0, 0);
        header.addView(title, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        addView(header);

        ScrollView scroll = new ScrollView(host);
        scroll.setFillViewport(true);
        body = new LinearLayout(host);
        body.setOrientation(VERTICAL);
        body.setGravity(Gravity.CENTER);
        body.setPadding(side, 0, side, side);
        scroll.addView(body);
        addView(scroll, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));
        start();
    }

    @Override protected void onDetachedFromWindow() {
        super.onDetachedFromWindow();
        closed = true;
        // A code still waiting goes with the page, and so does a link that was
        // approved and then refused: what is left of it manages nothing. Asked
        // first, as it may have gone through while the finger was on its way.
        new Thread(this::endWaiting, "frame-link-end").start();
    }

    private void endWaiting() {
        try {
            JSONObject status = host.cloudCall("/api/cloud/status", null);
            if (waiting(status) || !managed(status) && !refusal(status).isEmpty()) {
                host.cloudCall("/api/cloud/disconnect", new JSONObject());
                host.runOnUiThread(host::cloudUnlinked);
            }
        } catch (Exception e) {
            Log.w(TAG, "cloud link end: " + e);
        }
    }

    private static boolean waiting(JSONObject status) {
        return status.optString("status").equals("connecting");
    }

    private static boolean managed(JSONObject status) {
        return status.optString("mode").equals("managed");
    }

    /** Why an approved frame was not let in; "" while it is not known. */
    private static String refusal(JSONObject status) {
        return status.isNull("managed_enroll_error") ? "" : status.optString("managed_enroll_error");
    }

    // ----------------------------------------------------------- the link

    private void start() {
        say("Asking FrameOS Cloud for a code...");
        new Thread(() -> {
            try {
                JSONObject status = host.cloudCall("/api/cloud/connect",
                        new JSONObject().put("scopes", new JSONArray(java.util.Arrays.asList(SCOPES))));
                // Left while the cloud was answering: the code came after the
                // page's own goodbye.
                if (closed) { endWaiting(); return; }
                JSONObject link = status.getJSONObject("connection");
                String code = link.optString("user_code");
                String where = link.optString("verification_uri");
                Bitmap qr = host.frameQr(link.isNull("verification_uri_complete")
                        ? where : link.optString("verification_uri_complete"));
                show(() -> showCode(code, where, qr));
                follow(status);
            } catch (Exception e) {
                Log.w(TAG, "cloud link: " + e);
                show(() -> showFailure("No code from FrameOS Cloud. Check that this device is on Wi-Fi, then try again.", true));
            }
        }, "frame-link").start();
    }

    /** Asks at the cloud's own pace until the code is approved, refused or too old. */
    private void follow(JSONObject status) throws Exception {
        while (waiting(status)) {
            JSONObject link = status.optJSONObject("connection");
            long wait = Math.max(2, link == null ? 5 : link.optInt("interval_seconds", 5)) * 1000L;
            for (long slept = 0; slept < wait && !closed; slept += 250) Thread.sleep(250);
            if (closed) return;
            try {
                status = host.cloudCall("/api/cloud/poll", new JSONObject());
            } catch (Exception e) {
                // The runtime restarting or Wi-Fi gone for a moment; the code is still good.
                Log.w(TAG, "cloud link poll: " + e);
            }
        }
        // Approved. The runtime polls by itself too, so the answer here may be
        // from the middle of its enrolling: ask until that has an end.
        if (status.optString("status").equals("connected")) {
            show(() -> say("Approved. Setting up the frame..."));
            for (int i = 0; i < ENROLL_SECONDS && !managed(status) && refusal(status).isEmpty(); i++) {
                Thread.sleep(1000);
                try {
                    status = host.cloudCall("/api/cloud/status", null);
                } catch (Exception e) {
                    Log.w(TAG, "cloud link status: " + e);
                }
            }
        }
        final JSONObject ended = status;
        if (!ended.optString("status").equals("connected")) {
            String why = ended.optString("poll_error");
            Log.i(TAG, "cloud link ended: " + why);
            show(() -> showFailure(why.contains("denied") ? "The link was turned down on FrameOS Cloud."
                    : why.contains("expired") ? "The code ran out before anyone entered it."
                    : "FrameOS Cloud ended the link.", false));
        } else if (managed(ended)) {
            Log.i(TAG, "cloud link: managed");
            show(() -> host.cloudLinked());
        } else {
            // Approved, but the frame was not let in (a full plan, for one).
            String why = refusal(ended);
            Log.w(TAG, "cloud link without the frame: " + why);
            show(() -> showNotManaged(why));
        }
    }

    private void show(Runnable page) {
        host.runOnUiThread(() -> { if (!closed) page.run(); });
    }

    // ----------------------------------------------------------- the page

    private TextView line(String text, int sp, int color) {
        TextView view = Ui.text(host, text, sp, color);
        view.setGravity(Gravity.CENTER);
        body.addView(view, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        return view;
    }

    private void say(String text) {
        body.removeAllViews();
        line(text, 16, Ui.MUTED);
    }

    private void showCode(String code, String where, Bitmap qr) {
        body.removeAllViews();
        String page = where.replaceFirst("^https?://", "");
        line(qr == null ? "Open this page on your phone or computer and enter the code:"
                : "Scan this with your phone, or open the page below and enter the code.", 16, Ui.TEXT);
        if (qr != null) {
            ImageView picture = new ImageView(host);
            picture.setImageBitmap(qr);
            picture.setContentDescription("QR code for " + page);
            int size = Ui.dp(host, 220);
            LayoutParams square = new LayoutParams(size, size);
            square.setMargins(0, Ui.dp(host, 8), 0, Ui.dp(host, 8));
            body.addView(picture, square);
        }
        line(page, 16, Ui.MUTED);
        TextView large = line(code, 40, Ui.TEXT);
        large.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        line("Waiting for you to approve this frame. The code works until you leave this page.", 14, Ui.MUTED);
    }

    private void showFailure(String why, boolean network) {
        say(why);
        LinearLayout row = Ui.row(host);
        row.addView(Ui.button(host, "Try again", v -> start()));
        if (network) row.addView(Ui.button(host, "Network", v -> host.openWifiSettings()));
        addButtons(row);
    }

    private void addButtons(LinearLayout row) {
        body.addView(row, new LayoutParams(Ui.dp(host, 180) * row.getChildCount(), LayoutParams.WRAP_CONTENT));
    }

    private void showNotManaged(String why) {
        say(why.equals("frame_quota_exceeded") ? "Your FrameOS Cloud plan has no room for another frame."
                : "The link was approved, but FrameOS Cloud did not take the frame"
                + (why.isEmpty() ? "." : ": " + why.replace('_', ' ') + "."));
        LinearLayout row = Ui.row(host);
        // Asks again over the link that was just made (POST /api/cloud/managed).
        row.addView(Ui.button(host, "Try again", v -> {
            say("Asking FrameOS Cloud again...");
            new Thread(() -> {
                String again = why;
                try {
                    JSONObject status = host.cloudCall("/api/cloud/managed", new JSONObject().put("enabled", true));
                    if (managed(status)) {
                        show(() -> host.cloudLinked());
                        return;
                    }
                } catch (Exception e) {
                    Log.w(TAG, "cloud link enroll: " + e);
                }
                show(() -> showNotManaged(again));
            }, "frame-link").start();
        }));
        addButtons(row);
    }
}
