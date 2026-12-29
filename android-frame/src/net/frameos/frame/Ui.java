package net.frameos.frame;

import android.content.Context;
import android.graphics.drawable.GradientDrawable;
import android.util.TypedValue;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** The looks the settings sheet's two pages share (Panel, ScenePicker). */
final class Ui {
    static final int ACCENT = 0xFF2F6FEB;
    static final int BUTTON = 0xFF2A2A2E;
    static final int CARD = 0xFF17171A;
    static final int TEXT = 0xFFECECEC;
    static final int MUTED = 0xFF9A9A9A;
    static final int WARN = 0xFFF87171;

    private Ui() { }

    static int dp(Context context, float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }

    static LinearLayout row(Context context) {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        return row;
    }

    static TextView text(Context context, String value, int sp, int color) {
        TextView view = new TextView(context);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        view.setPadding(0, dp(context, 6), 0, dp(context, 6));
        return view;
    }

    static Button button(Context context, String label, View.OnClickListener onClick) {
        Button button = new Button(context);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        button.setTextColor(0xFFFFFFFF);
        button.setBackground(background(context, BUTTON));
        button.setOnClickListener(onClick);
        int x = dp(context, 12), y = dp(context, 10);
        button.setPadding(x, y, x, y);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1);
        int gap = dp(context, 4);
        params.setMargins(gap, gap, gap, gap);
        button.setLayoutParams(params);
        return button;
    }

    static GradientDrawable background(Context context, int color) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(context, 10));
        return drawable;
    }
}
