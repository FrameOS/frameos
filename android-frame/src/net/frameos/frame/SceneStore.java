package net.frameos.frame;

import android.util.JsonReader;
import android.util.JsonToken;
import android.util.JsonWriter;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.math.BigDecimal;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * The scenes a new frame starts with: the scene store's public listing, the
 * ones picked downloaded from it, and the frame's scenes saved through the
 * runtime's own API (`POST /api/frames/<id>`), as its admin page saves them.
 *
 * Only for a frame nobody else keeps the scenes of. A backend's or FrameOS
 * Cloud's frame gets its list from there, and the next push would take away
 * what was put on here (docs/scene-store.md).
 */
final class SceneStore {
    private static final String TAG = "FrameOSFrame";
    private static final int MAX_BYTES = 8 * 1024 * 1024;
    private static final int PAGE = 24;          // the listing for frames gives no more at once
    private static final int MAX_PAGES = 40;
    private static final int DOWNLOADS = 4;

    // What an Android frame starts with, by name and in this order: the
    // flasher's "A few to start" of a touch board (cloud-frontend
    // starterScenes.ts). The first is the one the frame shows.
    private static final List<String> STARTERS = Arrays.asList(
            "Ticking clock", "Weather", "Scene store", "Files", "Calculator", "To-do");
    static final String STORE_NAME = "Scene store";
    private static final String STARTER_SHELF = "A few to start with";

    // The store's shelves of layouts, which go around the scenes and show
    // nothing of their own. A new frame wears DEFAULT_LAYOUT until somebody
    // says otherwise: a bar with the time over every scene, and a tap on it is
    // the list of them. With none its scenes fill the glass one at a time, and
    // nothing on it leads to the next. It stands among the layouts made for
    // one device each, by an old name where the store has not got the new one
    // yet; the others there are about keys a tablet has not.
    private static final List<String> LAYOUTS = Arrays.asList("desktops", "layouts", "devices");
    private static final String DEVICE_LAYOUTS = "devices";
    private static final String DEFAULT_LAYOUT = "Pocket apps";
    private static final List<String> DEFAULT_LAYOUT_WAS = Arrays.asList("Pocket reader", "reTerminal Sticky");
    /** The runtime's word for no layout at all (frameos/layout_choice.nim). */
    static final String NO_LAYOUT = "none";
    // This frame has no ffmpeg, no Chromium and no shell.
    private static final Set<String> CANNOT = new HashSet<>(Arrays.asList("linux", "video"));

    // What a scene's apps may do on the frame past showing something, as the
    // store lists it (`flags`), in the words every other list of scenes has
    // for it: frontend/src/utils/sceneAccess.ts, its red tags and its order
    // (shared-spa/starter-scenes.test.ts holds the two together).
    private static final String[][] ASKS = {
            {"files", "reads all files"},
            {"assets-write", "writes files"},
            {"frame", "changes frame settings"},
            {"code", "reads and changes this frame's scenes"},
            {"store", "installs and removes scenes"},
            {"microphone", "records sound"},
    };

    static final class Scene {
        String id, name, about, category, thumb;
        String asks = "";    // what its apps may do on the frame ("writes files, records sound")
        boolean trusted;     // its publisher has a badge
        boolean installed;   // on this frame already
    }

    /** What the store has for this frame: scenes by its shelves, and layouts by theirs. */
    static final class Listing {
        final List<Shelf> scenes = new ArrayList<>();
        final List<Shelf> layouts = new ArrayList<>();

        /** The layout a new frame starts with; null when the store does not list it. */
        Scene defaultLayout() {
            List<Scene> all = new ArrayList<>();
            for (Shelf shelf : layouts) all.addAll(shelf.scenes);
            return named(all, DEFAULT_LAYOUT);
        }
    }

    static final class Shelf {
        final String title;
        final List<Scene> scenes = new ArrayList<>();
        Shelf(String title) { this.title = title; }
    }

    /** The frame as its runtime describes it. */
    static final class FrameState {
        String plane = "";            // who keeps the scenes: "", "backend" or "cloud"
        boolean linked;               // to FrameOS Cloud, managed from there or not
        String account = "";          // whose, when the cloud said
        boolean locked;               // the owner turned the settings on the screen off
        String provider = "https://cloud.frameos.net";
        String version = "";
        int scenes;                   // without the layouts
        final Set<String> fromStore = new HashSet<>();
        String layout = "";           // chosen on the frame: an id, NO_LAYOUT, or "" for each scene's own
        private String ownLayout = "";                                 // what the first scene to name one names
        private final Map<String, String> layouts = new HashMap<>();   // on the frame: id to name
        private final Map<String, String> layoutIds = new HashMap<>(); // and the store's id to it

        boolean installsHere() { return plane.isEmpty() && !locked; }

        boolean canLink() { return plane.isEmpty() && !linked && !locked; }

        /** The id of the layout the scenes wear, as the runtime decides it; "" for none. */
        String wornLayout() {
            String worn = layout.isEmpty() || !layout.equals(NO_LAYOUT) && !layouts.containsKey(layout)
                    ? ownLayout : layout;
            return layouts.containsKey(worn) ? worn : "";
        }

        String layoutName() {
            String name = layouts.get(wornLayout());
            return name == null ? "" : name;
        }

        /** This layout's id on the frame; null when the frame does not have it. */
        String idOf(Scene layout) { return layoutIds.get(layout.id); }
    }

    interface Progress { void at(int done, int total); }

    static final class Installed {
        final List<String> sceneIds = new ArrayList<>();   // the frame's ids, in the order picked, no layout's
        int failed;
    }

    /** The store's own limit: 240 scenes in 15 minutes for one address, a whole home's frames together. */
    static final class TooMany extends Exception { }

    private SceneStore() { }

    // ------------------------------------------------------------- the frame

    /** Read in a stream: a frame with every scene on it answers with megabytes. */
    static FrameState readFrame(MainActivity host) throws Exception {
        FrameState state = new FrameState();
        JSONObject cloud = new JSONObject(text(frame(host, "/api/cloud/status", 10000)));
        String provider = cloud.optString("provider_url", "");
        if (provider.startsWith("https://") || provider.startsWith("http://")) {
            state.provider = provider.replaceAll("/+$", "");
        }
        JSONObject link = cloud.optJSONObject("link");
        state.linked = cloud.optString("status").equals("connected");
        if (link != null && !link.isNull("account_email")) state.account = link.optString("account_email");
        if (cloud.optBoolean("backend_managed", false)) state.plane = "backend";
        else if ("managed".equals(cloud.optString("mode", ""))) state.plane = "cloud";
        try (JsonReader json = reader(frame(host, "/api/frames/" + host.frameId(), 30000))) {
            enterFrame(json);
            while (json.hasNext()) {
                switch (json.nextName()) {
                    case "version":
                        java.util.regex.Matcher version = java.util.regex.Pattern
                                .compile("^\\d+\\.\\d+\\.\\d+").matcher(string(json));
                        if (version.find()) state.version = version.group();
                        break;
                    case "frame_settings_on_screen":
                        if (json.peek() == JsonToken.BOOLEAN) state.locked = !json.nextBoolean();
                        else json.skipValue();
                        break;
                    case "scenes":
                        if (json.peek() != JsonToken.BEGIN_ARRAY) { json.skipValue(); break; }
                        json.beginArray();
                        while (json.hasNext()) readScene(json, state);
                        json.endArray();
                        break;
                    case "layout_choice":
                        state.layout = string(json);
                        break;
                    default:
                        json.skipValue();
                }
            }
        }
        return state;
    }

    /** The answer is `{"frame": {...}}`: leaves the reader inside the frame. */
    private static void enterFrame(JsonReader json) throws Exception {
        json.beginObject();
        while (json.hasNext()) {
            if ("frame".equals(json.nextName())) {
                json.beginObject();
                return;
            }
            json.skipValue();
        }
        throw new Exception("no frame in the answer");
    }

    private static void readScene(JsonReader json, FrameState state) throws Exception {
        if (json.peek() != JsonToken.BEGIN_OBJECT) { json.skipValue(); return; }
        String id = "", name = "", store = "", wears = "";
        boolean layout = false;
        json.beginObject();
        while (json.hasNext()) {
            String key = json.nextName();
            switch (key) {
                case "id": id = string(json); break;
                case "name": name = string(json); break;
                case "origin":
                case "layout":
                case "settings":
                    if (json.peek() != JsonToken.BEGIN_OBJECT) { json.skipValue(); break; }
                    json.beginObject();
                    while (json.hasNext()) {
                        switch (key + "." + json.nextName()) {
                            case "origin.storeSceneId": store = string(json).toLowerCase(); break;
                            case "layout.sceneId": wears = string(json); break;
                            case "settings.isLayout":
                                if (json.peek() == JsonToken.BOOLEAN) layout = json.nextBoolean();
                                else json.skipValue();
                                break;
                            default: json.skipValue();
                        }
                    }
                    json.endObject();
                    break;
                default: json.skipValue();
            }
        }
        json.endObject();
        if (!store.isEmpty()) state.fromStore.add(store);
        if (layout) {
            state.layouts.put(id, name);
            if (!store.isEmpty()) state.layoutIds.put(store, id);
        } else {
            state.scenes++;
            if (state.ownLayout.isEmpty()) state.ownLayout = wears;
        }
    }

    private static String string(JsonReader json) throws Exception {
        if (json.peek() == JsonToken.STRING) return json.nextString();
        json.skipValue();
        return "";
    }

    // ------------------------------------------------------------- the store

    /**
     * The store's scenes this frame can run, by the store's shelves, a few to
     * start with first, and its layouts by theirs. Left out, as the flasher and
     * the cloud's Add frame leave them out: what needs a key nobody has given
     * this frame yet.
     */
    static Listing listing(FrameState frame) throws Exception {
        String index = frame.provider + "/api/store/"
                + (frame.version.isEmpty() ? "" : frame.version + "/") + "repository.json";
        JSONArray templates = new JSONObject(text(open(index, 20000))).getJSONArray("templates");
        List<Scene> scenes = new ArrayList<>();
        for (int i = 0; i < templates.length(); i++) {
            JSONObject entry = templates.getJSONObject(i);
            Scene scene = new Scene();
            scene.id = entry.optString("sceneId", "").toLowerCase();
            scene.name = entry.optString("name", "");
            scene.about = entry.isNull("description") ? "" : entry.optString("description", "");
            scene.category = entry.optString("category", "");
            scene.asks = asks(entry);
            scene.trusted = !entry.isNull("authorBadge") && !entry.optString("authorBadge", "").isEmpty();
            scene.installed = frame.fromStore.contains(scene.id);
            if (!scene.id.matches("[0-9a-f-]{36}") || scene.name.isEmpty()
                    || cannotRun(entry)) continue;
            if (scene.category.equals(DEVICE_LAYOUTS)) {
                if (DEFAULT_LAYOUT_WAS.contains(scene.name)) scene.name = DEFAULT_LAYOUT;
                if (!scene.name.equals(DEFAULT_LAYOUT)) continue;
            }
            scenes.add(scene);
        }
        Map<String, Shelf> shelves = new LinkedHashMap<>();
        Shelf starters = new Shelf(STARTER_SHELF);
        for (String name : STARTERS) {
            Scene scene = named(scenes, name);
            if (scene != null) starters.scenes.add(scene);
        }
        for (Map.Entry<String, String> category : addThumbs(frame, scenes).entrySet()) {
            shelves.put(category.getKey(), new Shelf(category.getValue()));
        }
        for (Scene scene : scenes) {
            if (starters.scenes.contains(scene)) continue;
            Shelf shelf = shelves.get(scene.category);
            if (shelf == null) {
                shelf = new Shelf("Other scenes");
                shelves.put(scene.category, shelf);
            }
            shelf.scenes.add(scene);
        }
        Listing result = new Listing();
        if (!starters.scenes.isEmpty()) result.scenes.add(starters);
        for (Map.Entry<String, Shelf> shelf : shelves.entrySet()) {
            if (shelf.getValue().scenes.isEmpty()) continue;
            if (shelf.getKey().equals(DEVICE_LAYOUTS)) {
                Shelf first = new Shelf("What a new frame starts with");
                first.scenes.addAll(shelf.getValue().scenes);
                result.layouts.add(0, first);
                continue;
            }
            (LAYOUTS.contains(shelf.getKey()) ? result.layouts : result.scenes).add(shelf.getValue());
        }
        return result;
    }

    private static String asks(JSONObject entry) {
        JSONArray flags = entry.optJSONArray("flags");
        Set<String> has = new HashSet<>();
        for (int i = 0; flags != null && i < flags.length(); i++) has.add(flags.optString(i));
        StringBuilder asks = new StringBuilder();
        for (String[] ask : ASKS) {
            if (has.contains(ask[0])) asks.append(asks.length() == 0 ? "" : ", ").append(ask[1]);
        }
        return asks.toString();
    }

    private static boolean cannotRun(JSONObject entry) {
        JSONArray needs = entry.optJSONArray("needs"), flags = entry.optJSONArray("flags");
        for (int i = 0; needs != null && i < needs.length(); i++) {
            if (CANNOT.contains(needs.optString(i))) return true;
        }
        for (int i = 0; flags != null && i < flags.length(); i++) {
            if (flags.optString(i).equals("shell") || flags.optString(i).startsWith("key:")) return true;
        }
        return false;
    }

    /** Anybody can publish a scene called Weather: the one by a publisher with a badge, else the first. */
    private static Scene named(List<Scene> scenes, String name) {
        Scene first = null;
        for (Scene scene : scenes) {
            if (!scene.name.equals(name)) continue;
            if (scene.trusted) return scene;
            if (first == null) first = scene;
        }
        return first;
    }

    /** The Scene store scene itself; null when the store does not list it. */
    static Scene storeScene(Listing listing) {
        for (Shelf shelf : listing.scenes) {
            Scene scene = named(shelf.scenes, STORE_NAME);
            if (scene != null) return scene;
        }
        return null;
    }

    /**
     * The small covers (a JPEG of 512 px on the store's CDN, where a cover can
     * be a megabyte) and the shelves' titles, from the store's listing for
     * frames. Without it the scenes are listed all the same.
     */
    private static Map<String, String> addThumbs(FrameState frame, List<Scene> scenes) {
        Map<String, String> categories = new LinkedHashMap<>();
        Map<String, Scene> byId = new HashMap<>();
        for (Scene scene : scenes) byId.put(scene.id, scene);
        // All pages at once: the index says about how many there are, and one
        // past the end is an empty answer. The listing holds back nothing but
        // what this frame cannot run, so it has a few more scenes.
        int pages = Math.min(MAX_PAGES, (scenes.size() + PAGE) / PAGE + 1);
        ExecutorService requests = Executors.newFixedThreadPool(DOWNLOADS);
        try {
            List<Future<JSONObject>> answers = new ArrayList<>();
            for (int page = 1; page <= pages; page++) {
                String url = frame.provider + "/api/store/device/scenes?limit=" + PAGE + "&page=" + page
                        + "&without=linux,video"
                        + (frame.version.isEmpty() ? "" : "&version=" + frame.version)
                        + (page == 1 ? "&categories=1" : "");
                answers.add(requests.submit(() -> new JSONObject(text(open(url, 15000)))));
            }
            for (Future<JSONObject> waiting : answers) {
                JSONObject answer = waiting.get();
                JSONArray titles = answer.optJSONArray("categories");
                for (int i = 0; titles != null && i < titles.length(); i++) {
                    JSONObject category = titles.getJSONObject(i);
                    categories.put(category.optString("slug"), category.optString("title"));
                }
                JSONArray listed = answer.getJSONArray("scenes");
                for (int i = 0; i < listed.length(); i++) {
                    JSONObject entry = listed.getJSONObject(i);
                    Scene scene = byId.get(entry.optString("id").toLowerCase());
                    if (scene != null && !entry.isNull("thumb")) scene.thumb = entry.optString("thumb");
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "scene store pictures: " + e);
        } finally {
            requests.shutdownNow();
        }
        return categories;
    }

    // ----------------------------------------------------------- the install

    /**
     * Downloads the scenes and saves them behind the ones the frame has, in
     * one save. A scene that did not download is left out and counted; a
     * scene the frame has under the same id stays as it is, since it may have
     * been changed there. `wear` is the layout every scene is shown in from then
     * on: one of the picks, one the frame has, or null for what it is now.
     */
    static Installed install(MainActivity host, FrameState frame, List<Scene> picks, Scene wear,
                             Progress progress) throws Exception {
        Installed result = new Installed();
        List<JSONObject> fresh = new ArrayList<>();
        String worn = wear == null ? null : frame.idOf(wear);
        boolean limited = false;
        ExecutorService downloads = Executors.newFixedThreadPool(DOWNLOADS);
        try {
            List<Future<List<JSONObject>>> waiting = new ArrayList<>();
            for (Scene pick : picks) waiting.add(downloads.submit(() -> download(frame, pick)));
            for (int i = 0; i < waiting.size(); i++) {
                try {
                    List<JSONObject> scenes = waiting.get(i).get();
                    fresh.addAll(scenes);
                    if (picks.get(i) == wear) {
                        for (JSONObject scene : scenes) if (worn == null && isLayout(scene)) worn = scene.getString("id");
                    }
                } catch (java.util.concurrent.ExecutionException e) {
                    Log.w(TAG, "scene " + picks.get(i).name + ": " + e.getCause());
                    result.failed++;
                    limited |= e.getCause() instanceof TooMany;
                }
                progress.at(i + 1, picks.size());
            }
        } finally {
            downloads.shutdownNow();
        }
        if (fresh.isEmpty()) throw limited ? new TooMany() : new Exception("no scene could be downloaded");
        File body = File.createTempFile("scenes", ".json", host.getCacheDir());
        try {
            try (OutputStream out = new BufferedOutputStream(new FileOutputStream(body))) {
                writeScenes(host, fresh, worn, out, result);
            }
            save(host, body);
        } finally {
            body.delete();
        }
        return result;
    }

    private static boolean isLayout(JSONObject scene) {
        JSONObject settings = scene.optJSONObject("settings");
        return settings != null && settings.optBoolean("isLayout");
    }

    /** A layout the frame has already, or NO_LAYOUT, around every scene from now on. */
    static void wear(MainActivity host, String layoutId) throws Exception {
        int code = host.postFrame("", new JSONObject().put("layout_choice", layoutId).toString());
        if (code != 200) throw new Exception("FrameOS refused the layout: http " + code);
    }

    private static List<JSONObject> download(FrameState frame, Scene pick) throws Exception {
        // `app=1`: the runtime in this app reads a scene that is one app as it
        // is written (docs/scene-apps.md).
        String url = frame.provider + "/api/store/scenes/" + pick.id + "/scenes.json?app=1";
        JSONArray answer;
        try {
            answer = new JSONArray(text(open(url, 20000)));
        } catch (TooMany limit) {
            throw limit;
        } catch (Exception first) {
            Thread.sleep(1000);
            answer = new JSONArray(text(open(url, 20000)));
        }
        List<JSONObject> scenes = new ArrayList<>();
        for (int i = 0; i < answer.length(); i++) {
            JSONObject scene = answer.optJSONObject(i);
            JSONObject origin = scene == null ? null : scene.optJSONObject("origin");
            if (origin == null || scene.optString("id", "").isEmpty()
                    || !pick.id.equalsIgnoreCase(origin.optString("storeSceneId", ""))) continue;
            // Which scene the frame starts on is its owner's to say.
            scene.remove("default");
            scenes.add(scene);
        }
        if (scenes.isEmpty()) throw new Exception("not a store scene");
        return scenes;
    }

    /**
     * `{"scenes": [...]}`: the frame's own copied as they stand, then the fresh
     * ones; before them the layout to wear, when there is one.
     */
    private static void writeScenes(MainActivity host, List<JSONObject> fresh, String worn, OutputStream out,
                                    Installed result) throws Exception {
        Set<String> ids = new HashSet<>();
        OutputStreamWriter text = new OutputStreamWriter(out, "UTF-8");
        text.write("{");
        if (worn != null) text.write("\"layout_choice\":" + JSONObject.quote(worn) + ",");
        text.write("\"scenes\":[");
        boolean first = true;
        try (JsonReader json = reader(frame(host, "/api/frames/" + host.frameId(), 30000))) {
            enterFrame(json);
            while (json.hasNext()) {
                if (!"scenes".equals(json.nextName()) || json.peek() != JsonToken.BEGIN_ARRAY) {
                    json.skipValue();
                    continue;
                }
                json.beginArray();
                while (json.hasNext()) {
                    if (!first) text.write(",");
                    first = false;
                    JsonWriter copy = new JsonWriter(text);
                    copy(json, copy, 0, ids);
                    copy.flush();
                }
                json.endArray();
            }
        }
        for (JSONObject scene : fresh) {
            String id = scene.getString("id");
            if (ids.add(id)) {
                if (!first) text.write(",");
                first = false;
                text.write(scene.toString());
            }
            if (!isLayout(scene)) result.sceneIds.add(id);
        }
        text.write("]}");
        text.flush();
    }

    /** One value from the reader to the writer; a scene's own `id` is noted on the way. */
    private static void copy(JsonReader in, JsonWriter out, int depth, Set<String> ids) throws Exception {
        switch (in.peek()) {
            case BEGIN_OBJECT:
                in.beginObject();
                out.beginObject();
                while (in.hasNext()) {
                    String name = in.nextName();
                    out.name(name);
                    if (depth == 0 && name.equals("id") && in.peek() == JsonToken.STRING) {
                        String id = in.nextString();
                        ids.add(id);
                        out.value(id);
                    } else {
                        copy(in, out, depth + 1, ids);
                    }
                }
                in.endObject();
                out.endObject();
                break;
            case BEGIN_ARRAY:
                in.beginArray();
                out.beginArray();
                while (in.hasNext()) copy(in, out, depth + 1, ids);
                in.endArray();
                out.endArray();
                break;
            case BOOLEAN: out.value(in.nextBoolean()); break;
            case NULL: in.nextNull(); out.nullValue(); break;
            // The digits as they were written: a double would turn 1 into 1.0.
            case NUMBER: out.value(new BigDecimal(in.nextString())); break;
            default: out.value(in.nextString());
        }
    }

    private static void save(MainActivity host, File body) throws Exception {
        HttpURLConnection c = host.frameRequest("/api/frames/" + host.frameId(), 60000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json");
        c.setFixedLengthStreamingMode(body.length());
        try (InputStream in = new FileInputStream(body); OutputStream out = c.getOutputStream()) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        }
        int code = host.answer(c);
        c.disconnect();
        if (code != 200) throw new Exception("FrameOS refused the scenes: http " + code);
    }

    // ----------------------------------------------------------- the network

    static HttpURLConnection open(String url, int readTimeoutMs) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(10000);
        c.setReadTimeout(readTimeoutMs);
        return c;
    }

    /**
     * Tells the store's moderators about a scene, with no account: the reason
     * is one of the store's words (ReportPage), so nobody types on a frame.
     */
    static void report(FrameState frame, Scene scene, String reason) throws Exception {
        HttpURLConnection c = open(frame.provider + "/api/store/device/scenes/" + scene.id + "/report", 15000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json");
        try (OutputStream out = c.getOutputStream()) {
            out.write(new JSONObject().put("reason", reason).toString().getBytes("UTF-8"));
        }
        body(c).close();
    }

    private static InputStream body(HttpURLConnection c) throws Exception {
        return body(c, c.getResponseCode());
    }

    private static InputStream body(HttpURLConnection c, int code) throws Exception {
        if (code != 200) {
            c.disconnect();
            if (code == 429) throw new TooMany();
            throw new Exception("http " + code);
        }
        return c.getInputStream();
    }

    /** An answer of the runtime's own API. */
    private static InputStream frame(MainActivity host, String path, int readTimeoutMs) throws Exception {
        HttpURLConnection c = host.frameRequest(path, readTimeoutMs);
        return body(c, host.answer(c));
    }

    private static JsonReader reader(InputStream in) throws Exception {
        return new JsonReader(new InputStreamReader(in, "UTF-8"));
    }

    static byte[] bytes(HttpURLConnection c, int max) throws Exception {
        return bytes(body(c), max);
    }

    private static byte[] bytes(InputStream stream, int max) throws Exception {
        try (InputStream in = stream) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
                if (out.size() > max) throw new Exception("too big");
            }
            return out.toByteArray();
        }
    }

    private static String text(HttpURLConnection c) throws Exception {
        return text(body(c));
    }

    private static String text(InputStream in) throws Exception {
        return new String(bytes(in, MAX_BYTES), "UTF-8");
    }
}
