package net.frameos.frame;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The scene store's scenes to tick and install, by the store's shelves, each
 * with its picture; or its layouts, any number of them, and which one is the
 * default, around every scene. A page over the settings (Sheet.showOver): it
 * is made when it opens and its pictures go with it.
 *
 * A new frame's scenes come with a layout ticked (SceneStore.defaultLayout):
 * one tile, to leave out or keep. The rest are on the layouts' own page.
 */
final class ScenePicker extends LinearLayout {
    private static final String TAG = "FrameOSFrame";
    private static final int PICTURES = 3;          // downloads at once
    private static final int MAX_PICTURE = 4 * 1024 * 1024;

    private final MainActivity host;
    private final boolean layouts;                  // the layouts' page
    private final LinearLayout shelves;
    private final Button all, install;
    private final TextView status;
    private final List<Tile> tiles = new ArrayList<>();
    private final ExecutorService pictures = Executors.newFixedThreadPool(PICTURES);
    private SceneStore.FrameState frame;
    private Tile wearing;                           // the default: the layout around every scene; null leaves it as it is
    private boolean installing, closed;
    private ReportPage reporting;

    ScenePicker(MainActivity host, boolean layouts) {
        super(host);
        this.host = host;
        this.layouts = layouts;
        setOrientation(VERTICAL);
        setClickable(true);   // a tap between the tiles is not the settings' below
        int side = Ui.dp(host, 24);

        LinearLayout header = Ui.row(host);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(side, Ui.dp(host, 16), side, Ui.dp(host, 8));
        Button back = Ui.button(host, "Back", v -> host.closeOver());
        back.setLayoutParams(wide(100));
        header.addView(back);
        TextView title = Ui.text(host, layouts ? "Choose layouts" : "Choose scenes", 22, Ui.TEXT);
        title.setTypeface(null, Typeface.BOLD);
        title.setPadding(Ui.dp(host, 12), 0, 0, 0);
        header.addView(title, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        all = Ui.button(host, layouts ? "No layout" : "Select all", v -> {
            if (layouts) wear(SceneStore.NO_LAYOUT); else tickAll(tiles);
        });
        all.setLayoutParams(wide(140));
        all.setVisibility(GONE);
        header.addView(all);
        addView(header);

        ScrollView scroll = new ScrollView(host);
        shelves = new LinearLayout(host);
        shelves.setOrientation(VERTICAL);
        shelves.setPadding(side, 0, side, Ui.dp(host, 16));
        scroll.addView(shelves);
        addView(scroll, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));

        LinearLayout footer = Ui.row(host);
        footer.setGravity(Gravity.CENTER_VERTICAL);
        footer.setPadding(side, Ui.dp(host, 8), side, Ui.dp(host, 16));
        footer.setBackgroundColor(Ui.CARD);
        status = Ui.text(host, "", 15, Ui.MUTED);
        footer.addView(status, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        install = Ui.button(host, "Install", v -> installTicked());
        install.setLayoutParams(wide(200));
        footer.addView(install);
        addView(footer);
        load();
    }

    private LayoutParams wide(int dp) {
        LayoutParams params = new LayoutParams(Ui.dp(host, dp), LayoutParams.WRAP_CONTENT);
        int gap = Ui.dp(host, 4);
        params.setMargins(gap, gap, gap, gap);
        return params;
    }

    @Override protected void onDetachedFromWindow() {
        super.onDetachedFromWindow();
        closed = true;
        pictures.shutdownNow();
    }

    // -------------------------------------------------------------- the list

    private void load() {
        shelves.removeAllViews();
        status.setText("Loading the scene store...");
        update();
        new Thread(() -> {
            try {
                SceneStore.FrameState state = SceneStore.readFrame(host);
                SceneStore.Listing listing = SceneStore.listing(state);
                host.runOnUiThread(() -> { if (!closed) show(state, listing); });
            } catch (Exception e) {
                Log.w(TAG, "scene store: " + e);
                host.runOnUiThread(() -> { if (!closed) showFailure(); });
            }
        }, "frame-store").start();
    }

    private void showFailure() {
        status.setText("");
        shelves.addView(Ui.text(host, "The scene store could not be reached. Check that this device is on Wi-Fi, then try again.",
                16, Ui.TEXT));
        LinearLayout row = Ui.row(host);
        row.addView(Ui.button(host, "Try again", v -> load()));
        row.addView(Ui.button(host, "Network", v -> host.openWifiSettings()));
        shelves.addView(row);
    }

    private void show(SceneStore.FrameState state, SceneStore.Listing listing) {
        frame = state;
        // A new frame starts with the first shelf ticked, and the layout after it.
        boolean fresh = state.scenes == 0 && !layouts;
        SceneStore.Scene start = fresh && state.wornLayout().isEmpty() ? listing.defaultLayout() : null;
        List<SceneStore.Shelf> shown = layouts ? listing.layouts : listing.scenes;
        for (int i = 0; i < shown.size(); i++) {
            show(shown.get(i), layouts, fresh && i == 0);
            if (i > 0 || start == null) continue;
            SceneStore.Shelf around = new SceneStore.Shelf("Layout");
            around.scenes.add(start);
            show(around, true, true);
        }
        shelves.addView(Ui.text(host, layouts ? "Something wrong with a layout? Hold a finger on it to report it."
                : "Something wrong with a scene? Hold a finger on it to report it.", 13, Ui.MUTED));
        all.setVisibility(layouts && state.wornLayout().isEmpty() ? GONE : VISIBLE);
        update();
        for (Tile tile : tiles) tile.loadPicture();
    }

    private void show(SceneStore.Shelf shelf, boolean ofLayouts, boolean ticked) {
        List<Tile> here = new ArrayList<>();
        Grid grid = new Grid();
        for (SceneStore.Scene scene : shelf.scenes) {
            Tile tile = new Tile(scene, ofLayouts);
            tile.tick(ticked);
            if (ofLayouts && tile.ticked) wearing = tile;
            here.add(tile);
            grid.addView(tile);
        }
        tiles.addAll(here);
        LinearLayout heading = Ui.row(host);
        heading.setGravity(Gravity.CENTER_VERTICAL);
        heading.setPadding(0, Ui.dp(host, 14), 0, 0);
        TextView title = Ui.text(host, shelf.title, 18, Ui.TEXT);
        title.setTypeface(null, Typeface.BOLD);
        heading.addView(title, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        TextView toggle = Ui.text(host, "Select all", 14, Ui.MUTED);
        toggle.setPadding(Ui.dp(host, 16), Ui.dp(host, 10), Ui.dp(host, 4), Ui.dp(host, 10));
        toggle.setOnClickListener(v -> tickAll(here));
        boolean any = false;
        for (Tile tile : here) any |= !tile.scene.installed;
        toggle.setVisibility(any && !ofLayouts ? VISIBLE : INVISIBLE);
        heading.addView(toggle);
        shelves.addView(heading);
        shelves.addView(grid);
    }

    /** Every one of them, or none when they all are already. */
    private void tickAll(List<Tile> which) {
        if (installing) return;
        boolean on = false;
        for (Tile tile : which) if (!tile.layout && !tile.scene.installed && !tile.ticked) on = true;
        for (Tile tile : which) if (!tile.layout) tile.tick(on);
        update();
    }

    /** The layouts ticked that are to be installed. */
    private List<SceneStore.Scene> tickedLayouts() {
        List<SceneStore.Scene> found = new ArrayList<>();
        for (Tile tile : tiles) if (tile.layout && tile.ticked) found.add(tile.scene);
        return found;
    }

    /**
     * Ticks a layout, or takes the tick off. The first one ticked on a frame
     * whose scenes wear none is the default, as in the flasher and the web
     * app; when the default goes, the next one ticked is.
     */
    private void pickLayout(Tile picked) {
        picked.tick(!picked.ticked);
        if (picked.ticked && wearing == null && frame.wornLayout().isEmpty()) wearing = picked;
        if (!picked.ticked && wearing == picked) {
            wearing = null;
            if (frame.wornLayout().isEmpty()) {
                for (Tile tile : tiles) if (wearing == null && tile.layout && tile.ticked) wearing = tile;
            }
        }
        restate();
    }

    /** Around every scene from now on: one that is installed, or one ticked for it. */
    private void makeDefault(Tile picked) {
        if (!picked.scene.installed) picked.tick(true);
        wearing = picked;
        restate();
    }

    private void restate() {
        for (Tile tile : tiles) if (tile.layout) tile.tick(tile.ticked);
    }

    private List<SceneStore.Scene> ticked() {
        List<SceneStore.Scene> scenes = new ArrayList<>();
        for (Tile tile : tiles) if (tile.ticked && !tile.layout) scenes.add(tile.scene);
        return scenes;
    }

    private void update() {
        if (layouts) {
            updateLayouts();
            return;
        }
        int count = ticked().size(), open = 0;
        for (Tile tile : tiles) if (!tile.scene.installed && !tile.layout) open++;
        all.setText(count > 0 && count == open ? "Select none" : "Select all");
        if (!installing) {
            install.setText(count == 0 ? "Install" : count == 1 ? "Install 1 scene" : "Install " + count + " scenes");
            if (!tiles.isEmpty()) status.setText(count == 0 ? "Tick the scenes to put on this frame." : count + " of " + open + " selected");
        }
        ready(count > 0);
    }

    private void updateLayouts() {
        int count = tickedLayouts().size();
        if (!installing) {
            install.setText(count == 0 ? wearing == null ? "Install" : "Use " + wearing.scene.name
                    : count == 1 ? "Install 1 layout" : "Install " + count + " layouts");
            if (!tiles.isEmpty()) status.setText(wearing != null
                    ? "Default: " + wearing.scene.name + ", around every scene."
                    : frame.layoutName().isEmpty() ? "Tick the layouts to put on this frame. One is the default, around every scene."
                    : "Scenes are shown in " + frame.layoutName() + ".");
        }
        ready(count > 0 || wearing != null);
        all.setEnabled(!installing);
    }

    private void ready(boolean picked) {
        boolean ready = picked && !installing;
        install.setEnabled(ready);
        install.setAlpha(ready ? 1f : 0.5f);
        install.setBackground(Ui.background(host, ready ? Ui.ACCENT : Ui.BUTTON));
    }

    private void installTicked() {
        List<SceneStore.Scene> picks = ticked();
        picks.addAll(tickedLayouts());
        SceneStore.Scene wear = wearing == null ? null : wearing.scene;
        if (installing || picks.isEmpty() && wear == null) return;
        if (picks.isEmpty()) {
            wear(frame.idOf(wear));
            return;
        }
        installing = true;
        install.setText("Installing...");
        update();
        host.installScenes(frame, picks, wear, message -> status.setText(message), this::failed);
    }

    private void wear(String layoutId) {
        if (installing) return;
        installing = true;
        update();
        host.wearLayout(layoutId, this::failed);
    }

    private void failed(String why) {
        installing = false;
        update();
        status.setText(why);
    }

    /** Over the list, which keeps its ticks and its place. */
    private void report(SceneStore.Scene scene) {
        if (installing || reporting != null) return;
        for (int i = 0; i < getChildCount(); i++) getChildAt(i).setVisibility(GONE);
        reporting = new ReportPage(host, frame, scene, this::closeReport);
        addView(reporting, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    }

    /** True when there was one to close. */
    boolean closeReport() {
        if (reporting == null) return false;
        removeView(reporting);
        reporting = null;
        for (int i = 0; i < getChildCount(); i++) getChildAt(i).setVisibility(VISIBLE);
        return true;
    }

    // ------------------------------------------------------------- the tiles

    /** As many columns as fit, every cell as wide as the next and a row as tall as its tallest. */
    private final class Grid extends ViewGroup {
        private final int gap = Ui.dp(host, 10), cell = Ui.dp(host, 170);
        private int columns = 2, width;

        Grid() { super(host); }

        @Override protected void onMeasure(int widthSpec, int heightSpec) {
            int total = MeasureSpec.getSize(widthSpec);
            columns = Math.max(2, (total + gap) / (cell + gap));
            width = (total - gap * (columns - 1)) / columns;
            int spec = MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), height = 0;
            for (int i = 0; i < getChildCount(); i += columns) {
                int row = 0;
                for (int j = i; j < Math.min(i + columns, getChildCount()); j++) {
                    getChildAt(j).measure(spec, MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED));
                    row = Math.max(row, getChildAt(j).getMeasuredHeight());
                }
                height += row + (i > 0 ? gap : 0);
            }
            setMeasuredDimension(total, height);
        }

        @Override protected void onLayout(boolean changed, int l, int t, int r, int b) {
            int y = 0;
            for (int i = 0; i < getChildCount(); i += columns) {
                int row = 0;
                for (int j = i; j < Math.min(i + columns, getChildCount()); j++) {
                    View child = getChildAt(j);
                    int x = (j - i) * (width + gap);
                    child.layout(x, y, x + width, y + child.getMeasuredHeight());
                    row = Math.max(row, child.getMeasuredHeight());
                }
                y += row + gap;
            }
        }
    }

    /** One scene or layout: its picture with the tick on it, its name, a line about it and what it may do here. */
    private final class Tile extends LinearLayout {
        final SceneStore.Scene scene;
        final boolean layout;
        boolean ticked;
        private final ImageView picture;
        private final TextView tick, usual;

        Tile(SceneStore.Scene scene, boolean layout) {
            super(host);
            this.scene = scene;
            this.layout = layout;
            setOrientation(VERTICAL);
            int pad = Ui.dp(host, 6);
            setPadding(pad, pad, pad, pad);
            FrameLayout top = new FrameLayout(host);
            picture = new ImageView(host) {
                @Override protected void onMeasure(int widthSpec, int heightSpec) {
                    int width = MeasureSpec.getSize(widthSpec);
                    setMeasuredDimension(width, width * 3 / 5);
                }
            };
            picture.setScaleType(ImageView.ScaleType.CENTER_CROP);
            picture.setBackgroundColor(0xFF26262B);
            top.addView(picture, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT));
            tick = Ui.text(host, "", 13, 0xFFFFFFFF);
            tick.setGravity(Gravity.CENTER);
            tick.setTypeface(null, Typeface.BOLD);
            tick.setPadding(Ui.dp(host, 8), 0, Ui.dp(host, 8), 0);
            tick.setMinWidth(Ui.dp(host, 26));
            FrameLayout.LayoutParams corner = new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.WRAP_CONTENT, Ui.dp(host, 26), Gravity.TOP | Gravity.END);
            corner.setMargins(0, Ui.dp(host, 6), Ui.dp(host, 6), 0);
            top.addView(tick, corner);
            addView(top, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            TextView name = Ui.text(host, scene.name, 14, Ui.TEXT);
            name.setTypeface(null, Typeface.BOLD);
            name.setPadding(0, Ui.dp(host, 6), 0, 0);
            name.setSingleLine(true);
            name.setEllipsize(TextUtils.TruncateAt.END);
            addView(name);
            TextView about = Ui.text(host, scene.about, 12, Ui.MUTED);
            about.setPadding(0, Ui.dp(host, 2), 0, 0);
            about.setLines(2);
            about.setEllipsize(TextUtils.TruncateAt.END);
            addView(about);
            if (!scene.asks.isEmpty()) {
                TextView asks = Ui.text(host, scene.asks, 12, Ui.WARN);
                asks.setPadding(0, Ui.dp(host, 2), 0, 0);
                addView(asks);
            }
            usual = Ui.text(host, "", 13, Ui.TEXT);
            usual.setTypeface(null, Typeface.BOLD);
            usual.setPadding(0, Ui.dp(host, 10), 0, Ui.dp(host, 10));
            usual.setVisibility(GONE);
            usual.setOnClickListener(v -> {
                if (installing || isDefault()) return;
                makeDefault(this);
                update();
            });
            if (layout && layouts) addView(usual);

            // Said once, at the end of the list (show), and not on every tile.
            setOnLongClickListener(v -> {
                report(scene);
                return true;
            });
            setOnClickListener(v -> {
                if (installing || fixed()) return;
                if (layout) pickLayout(this); else tick(!ticked);
                update();
            });
            tick(false);
        }

        /** It is on the frame already. */
        private boolean fixed() { return scene.installed; }

        /** The layout every scene is in once this page is done. */
        private boolean isDefault() { return wearing == this || wearing == null && inUse(); }

        private boolean inUse() {
            return frame != null && scene.installed && frame.wornLayout().equals(frame.idOf(scene));
        }

        void tick(boolean on) {
            ticked = on && !fixed();
            String standing = layout && inUse() ? "In use" : scene.installed ? "Installed" : "";
            GradientDrawable card = Ui.background(host, Ui.CARD);
            card.setStroke(Ui.dp(host, 2), ticked ? Ui.ACCENT : Ui.CARD);
            setBackground(card);
            GradientDrawable badge = Ui.background(host,
                    ticked ? Ui.ACCENT : !standing.isEmpty() ? Ui.BUTTON : 0x99000000);
            badge.setCornerRadius(Ui.dp(host, 13));
            if (!ticked && standing.isEmpty()) badge.setStroke(Ui.dp(host, 2), 0xCCFFFFFF);
            tick.setBackground(badge);
            tick.setText(ticked ? "✓" : standing);
            // An installed layout still has something to tap: Make default.
            setAlpha(fixed() && !layout ? 0.6f : 1f);
            boolean offered = ticked || scene.installed;
            usual.setVisibility(offered ? VISIBLE : GONE);
            usual.setText(isDefault() ? "Default" : "Make default");
            usual.setTextColor(isDefault() ? Ui.MUTED : Ui.ACCENT);
            setContentDescription(scene.name + (ticked ? ", selected"
                    : standing.isEmpty() ? ", not selected" : ", " + standing.toLowerCase()));
        }

        void loadPicture() {
            if (scene.thumb == null || !scene.thumb.startsWith("http")) return;
            pictures.execute(() -> {
                try {
                    byte[] data = SceneStore.bytes(SceneStore.open(scene.thumb, 15000), MAX_PICTURE);
                    BitmapFactory.Options options = new BitmapFactory.Options();
                    options.inJustDecodeBounds = true;
                    BitmapFactory.decodeByteArray(data, 0, data.length, options);
                    options.inJustDecodeBounds = false;
                    // A tile is about 170 dp wide; a cover of 512 px is twice what most panels need.
                    options.inSampleSize = Math.max(1, options.outWidth / Math.max(1, Ui.dp(host, 170)));
                    options.inPreferredConfig = Bitmap.Config.RGB_565;
                    Bitmap bitmap = BitmapFactory.decodeByteArray(data, 0, data.length, options);
                    host.runOnUiThread(() -> picture.setImageBitmap(bitmap));
                } catch (Exception e) {
                    if (!closed) Log.w(TAG, "picture of " + scene.name + ": " + e);
                }
            });
        }
    }
}
