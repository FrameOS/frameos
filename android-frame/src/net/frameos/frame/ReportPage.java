package net.frameos.frame;

import android.graphics.Typeface;
import android.util.Log;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * What is wrong with a scene of the store, told to its moderators. Reasons to
 * tap and nothing to type: the keyboard would not turn with the settings. It
 * covers the scene list (ScenePicker), whose ticks stay as they were.
 */
final class ReportPage extends LinearLayout {
    /** The store's words (auth-web's scene-reports.ts) and what they say here. */
    private static final String[][] REASONS = {
            {"sexual", "Sexual content"},
            {"hateful", "Hateful or violent"},
            {"illegal", "Dangerous or illegal"},
            {"misleading", "Misleading, or spam"},
            {"copied", "Uses someone's work without permission"},
            {"broken", "Does not do what it says"},
    };

    private final MainActivity host;
    private final SceneStore.FrameState frame;
    private final SceneStore.Scene scene;
    private final Runnable close;
    private final LinearLayout body;

    ReportPage(MainActivity host, SceneStore.FrameState frame, SceneStore.Scene scene, Runnable close) {
        super(host);
        this.host = host;
        this.frame = frame;
        this.scene = scene;
        this.close = close;
        setOrientation(VERTICAL);
        int side = Ui.dp(host, 24);
        LinearLayout header = Ui.row(host);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(side, Ui.dp(host, 16), side, Ui.dp(host, 8));
        Button back = Ui.button(host, "Back", v -> close.run());
        back.setLayoutParams(new LayoutParams(Ui.dp(host, 100), LayoutParams.WRAP_CONTENT));
        header.addView(back);
        TextView title = Ui.text(host, "Report " + scene.name, 22, Ui.TEXT);
        title.setTypeface(null, Typeface.BOLD);
        title.setPadding(Ui.dp(host, 12), 0, 0, 0);
        header.addView(title, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        addView(header);
        ScrollView scroll = new ScrollView(host);
        body = new LinearLayout(host);
        body.setOrientation(VERTICAL);
        body.setPadding(side, 0, side, side);
        scroll.addView(body);
        addView(scroll, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));
        ask("");
    }

    private void ask(String problem) {
        body.removeAllViews();
        if (!problem.isEmpty()) body.addView(Ui.text(host, problem, 15, 0xFFFFB4A9));
        body.addView(Ui.text(host, "What is wrong with it? A person at FrameOS looks at every report. It is sent without your name or this frame's.",
                15, Ui.MUTED));
        for (String[] reason : REASONS) {
            Button button = Ui.button(host, reason[1], v -> send(reason[0]));
            LayoutParams params = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            params.setMargins(0, Ui.dp(host, 4), 0, Ui.dp(host, 4));
            body.addView(button, params);
        }
    }

    private void send(String reason) {
        say("Sending...");
        new Thread(() -> {
            String problem = "";
            try {
                SceneStore.report(frame, scene, reason);
            } catch (SceneStore.TooMany e) {
                problem = "Too many reports from this network today. Try again tomorrow.";
            } catch (Exception e) {
                Log.w("FrameOSFrame", "report: " + e);
                problem = "The report was not sent. Check that this device is on Wi-Fi, then try again.";
            }
            final String failed = problem;
            host.runOnUiThread(() -> {
                if (!failed.isEmpty()) { ask(failed); return; }
                say("Thank you. The report was sent.");
                body.addView(Ui.button(host, "Back to the scenes", v -> close.run()),
                        new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
            });
        }, "frame-report").start();
    }

    private void say(String words) {
        body.removeAllViews();
        body.addView(Ui.text(host, words, 16, Ui.TEXT));
    }
}
