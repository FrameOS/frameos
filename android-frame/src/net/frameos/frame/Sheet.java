package net.frameos.frame;

import android.content.Context;
import android.view.View;
import android.widget.FrameLayout;

/**
 * What comes up over the picture: the settings (Panel) and, over them, the
 * scenes to install (ScenePicker).
 *
 * It is turned as the picture is turned. The window is locked to the panel, so
 * nothing else would: on a frame hung upright the sheet lay on its side.
 */
final class Sheet extends FrameLayout {
    private int turn;
    private View over;

    Sheet(Context context) {
        super(context);
        setBackgroundColor(0xF2000000);
        setVisibility(GONE);
    }

    boolean isOpen() { return getVisibility() == VISIBLE; }

    /** Degrees clockwise, the canvas's own direction. Touches follow: the framework maps them. */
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

    /** A page over the settings. One at a time, and gone with its pictures when it closes. */
    void showOver(View page) {
        closeOver();
        over = page;
        getChildAt(0).setVisibility(INVISIBLE);
        page.setBackgroundColor(0xFF000000);
        addView(page, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    }

    /** True when there was one to close. */
    boolean closeOver() {
        if (over == null) return false;
        // A page of its own goes first, and what is under it stays.
        if (over instanceof ScenePicker && ((ScenePicker) over).closeReport()) return true;
        removeView(over);
        over = null;
        getChildAt(0).setVisibility(VISIBLE);
        return true;
    }
}
