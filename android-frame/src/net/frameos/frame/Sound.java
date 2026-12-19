package net.frameos.frame;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRouting;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMetadataRetriever;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * The frame's sound (docs/audio.md "The Android frame"): the player of what
 * the runtime's scenes ask with `frameos.audio`, over the same socket as the
 * touches (drivers/androidFrame/sound_link.nim).
 *
 * The runtime keeps every source, its level, its equalizer and its stop time,
 * and says what plays (`P`) with each one's shape; this decodes each with
 * Android's own decoders (MediaExtractor and MediaCodec: MP3, AAC, FLAC, Opus,
 * Vorbis), mixes them in the runtime's own core (jni/frameossound.c over
 * fos_mix.c) and plays the mix through one AudioTrack as media. It says how
 * each goes (`r`), what was heard of the ones a scene measures (`h`), and the
 * route Android plays to (`o`).
 *
 * Android's media volume is the frame's volume: the volume keys and the
 * slider move the frame's (`v`), and the frame page, a plane or a schedule
 * move Android's (`V`). It is applied once, by Android; the mix is at 100.
 * Where a device's volume is fixed, the frame's is applied in the mix instead.
 *
 * It asks for the audio focus like any media app: another app that plays
 * pauses the frame's sound until it is given back.
 */
final class Sound {
    private static final String TAG = "FrameOSSound";
    private static final int CHUNK = 1024;            // output frames a write
    private static final int REPORT_MS = 250;
    private static final int SAMPLES_MS = 33;
    private static final int VOLUME_SETTLE_MS = 300;  // a held key's steps are one change
    static final boolean AVAILABLE;

    static {
        boolean loaded;
        try {
            System.loadLibrary("frameossound");
            loaded = true;
        } catch (Throwable t) {
            Log.w(TAG, "no libframeossound: the frame has no sound");
            loaded = false;
        }
        AVAILABLE = loaded;
    }

    static native void mixInit(int rate);
    static native int mixOpen(String key, int rate);
    static native void mixClose(int handle);
    static native int mixWrite(int handle, short[] pcm, int offset, int frames);
    static native void mixMark(int handle, int mark);
    static native void mixShape(int handle, float gain, float preamp, float[] hz, float[] q, float[] db, int bands,
                                float left, float right, boolean paused);
    static native void mixFrame(int volume, boolean muted);
    static native int mixTake(short[] out, int frames);
    static native long mixTaken(int handle);
    static native boolean mixDrained(int handle);
    static native int mixHeard(int handle, int delay, short[] out);

    /** One write to the runtime, whole: false once it is gone. */
    interface Sender {
        boolean send(byte[] bytes);
    }

    private final AudioManager audio;
    private final Sender sender;
    private final int rate;
    private final boolean fixedVolume;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AudioAttributes attributes = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build();

    private final Map<Integer, Player> players = new HashMap<>(); // under `this`
    private volatile boolean running = true;
    private volatile boolean connected;
    private volatile boolean focused;
    private volatile boolean ducked;
    private Object focusRequest;                // an AudioFocusRequest from Android 8
    private final AudioManager.OnAudioFocusChangeListener focusListener = this::focusChanged;

    private AudioTrack track;                   // the mixer thread's
    private volatile long written;              // frames written to the track
    private volatile String route = "";
    // Android's media volume as last heard unmuted, or as the frame set it:
    // a muted stream reads 0 on newer Android, which is no volume. -1 unknown.
    private int volumeIndex = -1;
    private int lastIndex = -1;
    private boolean lastMuted;
    private long changedAt;
    private boolean changePending;
    private int askedIndex = -1;                // the volume the runtime set, not said back
    private boolean askedMuted;
    private final AudioDeviceCallback devices;

    Sound(Context context, Sender sender) {
        this.audio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        this.sender = sender;
        int native_ = AudioTrack.getNativeOutputSampleRate(AudioManager.STREAM_MUSIC);
        this.rate = native_ > 0 ? native_ : 48000;
        this.fixedVolume = audio.isVolumeFixed();
        mixInit(rate);
        devices = new AudioDeviceCallback() {
            @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { routeMoved(); }
            @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { routeMoved(); }
        };
        audio.registerAudioDeviceCallback(devices, main);
        Thread mixer = new Thread(this::mix, "frame-sound");
        mixer.setPriority(Thread.MAX_PRIORITY);
        mixer.start();
        new Thread(this::report, "frame-sound-report").start();
    }

    // ------------------------------------------------------- the runtime

    /** The runtime is there: it is told the output and Android's volume. */
    void connected() {
        connected = true;
        route = routeName();
        send("o " + rate + " " + route);
        synchronized (this) {
            lastIndex = -1;
            changePending = false;
            askedIndex = -1;
        }
        if (fixedVolume) {
            send("v fixed");
        } else {
            String line;
            synchronized (this) {
                boolean muted = audio.isStreamMute(AudioManager.STREAM_MUSIC);
                int index = heardIndex(muted);
                lastIndex = index;
                lastMuted = muted;
                line = volumeLine(index, muted);
            }
            send(line);
        }
    }

    /** Android's media volume now: a muted stream keeps the one it had. Under `this`. */
    private int heardIndex(boolean muted) {
        if (muted) return volumeIndex;
        volumeIndex = audio.getStreamVolume(AudioManager.STREAM_MUSIC);
        return volumeIndex;
    }

    /** `v <percent> <muted>`, or `v - 1` muted at a volume not known: the frame keeps its own. */
    private String volumeLine(int index, boolean muted) {
        return "v " + (index < 0 ? "-" : String.valueOf(percentOf(index))) + " " + (muted ? 1 : 0);
    }

    /** The runtime went: what it played stops with it. */
    void disconnected() {
        connected = false;
        List<Player> gone;
        synchronized (this) {
            gone = new ArrayList<>(players.values());
            players.clear();
            notifyAll();
        }
        for (Player p : gone) p.stop();
        abandonFocus();
    }

    /** A line of the runtime's about sound (`P`, `V`): true when it was one. */
    boolean heard(String line) {
        if (line.startsWith("P ")) {
            plays(line.substring(2));
            return true;
        }
        if (line.startsWith("V ")) {
            String[] parts = line.split(" ");
            if (parts.length >= 3) {
                try {
                    frameVolume(Integer.parseInt(parts[1]), parts[2].equals("1"));
                } catch (NumberFormatException ignored) { }
            }
            return true;
        }
        return false;
    }

    private void plays(String json) {
        JSONArray list;
        try {
            list = new JSONArray(json);
        } catch (Exception e) {
            Log.w(TAG, "plays: " + e);
            return;
        }
        Map<Integer, JSONObject> wanted = new HashMap<>();
        for (int i = 0; i < list.length(); i++) {
            JSONObject play = list.optJSONObject(i);
            if (play != null) wanted.put(play.optInt("id"), play);
        }
        List<Player> gone = new ArrayList<>();
        List<Player> fresh = new ArrayList<>();
        synchronized (this) {
            for (Map.Entry<Integer, Player> entry : new ArrayList<>(players.entrySet())) {
                if (!wanted.containsKey(entry.getKey())) {
                    gone.add(entry.getValue());
                    players.remove(entry.getKey());
                }
            }
        }
        // The gone first: a seek is a new player of the same key.
        for (Player p : gone) p.stop();
        boolean active = false;
        synchronized (this) {
            for (JSONObject play : wanted.values()) {
                Player p = players.get(play.optInt("id"));
                if (p == null) {
                    p = new Player(play);
                    players.put(p.id, p);
                    fresh.add(p);
                }
                p.shape(play);
                if (!p.paused) active = true;
            }
            notifyAll();
        }
        if (active && !focused) askFocus();
        if (wanted.isEmpty()) abandonFocus();
        for (Player p : fresh) p.start();
    }

    /** The frame's volume as the runtime moved it: Android's, or the mix's where Android's is fixed. */
    private void frameVolume(int volume, boolean muted) {
        volume = Math.max(0, Math.min(100, volume));
        if (fixedVolume) {
            mixFrame(volume, muted);
            return;
        }
        int max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        int index = volume == 0 ? 0 : Math.max(1, Math.round(volume * max / 100f));
        synchronized (this) {
            askedIndex = index;
            askedMuted = muted;
            volumeIndex = index;
        }
        try {
            audio.setStreamVolume(AudioManager.STREAM_MUSIC, index, 0);
            audio.adjustStreamVolume(AudioManager.STREAM_MUSIC,
                    muted ? AudioManager.ADJUST_MUTE : AudioManager.ADJUST_UNMUTE, 0);
        } catch (Exception e) {
            Log.w(TAG, "volume: " + e);
        }
    }

    private int percentOf(int index) {
        int max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
        return max > 0 ? Math.round(index * 100f / max) : 0;
    }

    /** Android's media volume, looked at a few times a second: a change that settled is the frame's. */
    private void pollVolume() {
        if (fixedVolume || !connected) return;
        boolean muted = audio.isStreamMute(AudioManager.STREAM_MUSIC);
        long now = SystemClock.uptimeMillis();
        String line = null;
        synchronized (this) {
            int index = heardIndex(muted);
            if (index != lastIndex || muted != lastMuted) {
                lastIndex = index;
                lastMuted = muted;
                changedAt = now;
                changePending = true;
            }
            if (changePending && now - changedAt >= VOLUME_SETTLE_MS) {
                changePending = false;
                boolean asked = index == askedIndex && muted == askedMuted;
                askedIndex = -1;
                if (!asked) line = volumeLine(index, muted);
            }
        }
        if (line != null) send(line);
    }

    private void send(String line) {
        if (!connected) return;
        sender.send((line + "\n").getBytes(StandardCharsets.UTF_8));
    }

    // ------------------------------------------------------- the focus

    private void askFocus() {
        int got;
        if (Build.VERSION.SDK_INT >= 26) {
            if (focusRequest == null) focusRequest = Focus.request(attributes, focusListener);
            got = Focus.ask(audio, focusRequest);
        } else {
            got = audio.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
        focused = got == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        synchronized (this) { notifyAll(); }
    }

    private void abandonFocus() {
        if (!focused) return;
        if (Build.VERSION.SDK_INT >= 26) {
            if (focusRequest != null) Focus.abandon(audio, focusRequest);
        } else {
            audio.abandonAudioFocus(focusListener);
        }
        focused = false;
    }

    private void focusChanged(int change) {
        switch (change) {
            case AudioManager.AUDIOFOCUS_GAIN:
                focused = true;
                ducked = false;
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                // Android 8 and newer duck by themselves.
                ducked = Build.VERSION.SDK_INT < 26;
                break;
            case AudioManager.AUDIOFOCUS_LOSS:
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                focused = false;
                break;
            default: break;
        }
        synchronized (this) { notifyAll(); }
    }

    /** The screen is back: the frame asks again for the sound another app took. */
    void resumed() {
        boolean active;
        synchronized (this) {
            active = false;
            for (Player p : players.values()) if (!p.paused) active = true;
        }
        if (active && !focused) askFocus();
    }

    /** Android 8's focus request, in a class of its own so Android 7 never loads it. */
    private static final class Focus {
        static Object request(AudioAttributes attributes, AudioManager.OnAudioFocusChangeListener listener) {
            return new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(attributes)
                    .setOnAudioFocusChangeListener(listener)
                    .build();
        }
        static int ask(AudioManager audio, Object request) {
            return audio.requestAudioFocus((AudioFocusRequest) request);
        }
        static void abandon(AudioManager audio, Object request) {
            audio.abandonAudioFocusRequest((AudioFocusRequest) request);
        }
    }

    // ------------------------------------------------------- the route

    private void routeMoved() {
        String now = routeName();
        if (!now.equals(route)) {
            route = now;
            send("o " + rate + " " + now);
        }
    }

    /** Where Android plays media now, in words: the track's device, else the likeliest. */
    private String routeName() {
        AudioDeviceInfo device = null;
        AudioTrack t = track;
        if (t != null) {
            try { device = t.getRoutedDevice(); } catch (Exception ignored) { }
        }
        if (device == null) {
            int best = -1;
            for (AudioDeviceInfo d : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                int rank = rankOf(d.getType());
                if (rank > best) {
                    best = rank;
                    device = d;
                }
            }
        }
        if (device == null) return "Speaker";
        String product = device.getProductName() == null ? "" : device.getProductName().toString().trim();
        switch (device.getType()) {
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return "Speaker";
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: return "Headphones";
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP: return product.isEmpty() ? "Bluetooth" : "Bluetooth: " + product;
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY: return product.isEmpty() ? "USB" : "USB: " + product;
            case AudioDeviceInfo.TYPE_HDMI:
            case AudioDeviceInfo.TYPE_HDMI_ARC: return "HDMI";
            case AudioDeviceInfo.TYPE_LINE_ANALOG:
            case AudioDeviceInfo.TYPE_LINE_DIGITAL: return "Line out";
            default: return product.isEmpty() ? "Android" : product;
        }
    }

    private static int rankOf(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP: return 6;
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_WIRED_HEADSET: return 5;
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE: return 4;
            case AudioDeviceInfo.TYPE_LINE_ANALOG:
            case AudioDeviceInfo.TYPE_LINE_DIGITAL: return 3;
            case AudioDeviceInfo.TYPE_HDMI:
            case AudioDeviceInfo.TYPE_HDMI_ARC: return 2;
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return 1;
            default: return 0;
        }
    }

    // ------------------------------------------------------- the mix

    private boolean sounding() {
        if (!focused) return false;
        for (Player p : players.values()) if (!p.paused && p.handle >= 0 && !p.done) return true;
        return false;
    }

    /** The mixer thread: the core's mix into the track while anything plays. */
    private void mix() {
        short[] buffer = new short[CHUNK * 2];
        while (running) {
            boolean go;
            boolean any;
            synchronized (this) {
                go = sounding();
                any = !players.isEmpty();
            }
            if (!go) {
                // Paused at once (what it holds plays when it goes on), then
                // a wait for something to sound again.
                AudioTrack t = track;
                if (t != null && t.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) t.pause();
                if (t != null && !any) {
                    // Nothing left: the track and what it holds go.
                    t.flush();
                    t.release();
                    track = null;
                    written = 0;
                }
                synchronized (this) {
                    if (running && !sounding()) {
                        try { wait(100); } catch (InterruptedException e) { return; }
                    }
                }
                continue;
            }
            AudioTrack t = track;
            if (t == null) {
                t = newTrack();
                if (t == null) {
                    SystemClock.sleep(500);
                    continue;
                }
                track = t;
                written = 0;
                main.post(this::routeMoved);
            }
            if (t.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) t.play();
            t.setVolume(ducked ? 0.2f : 1f);
            mixTake(buffer, CHUNK);
            int at = 0;
            while (at < buffer.length && running) {
                int n = t.write(buffer, at, buffer.length - at);
                if (n <= 0) break;
                at += n;
            }
            written += CHUNK;
        }
        AudioTrack t = track;
        track = null;
        if (t != null) t.release();
    }

    private AudioTrack newTrack() {
        int min = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT);
        try {
            AudioTrack t = new AudioTrack.Builder()
                    .setAudioAttributes(attributes)
                    .setAudioFormat(new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(rate)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                            .build())
                    .setBufferSizeInBytes(Math.max(min, rate / 10 * 4))
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();
            t.addOnRoutingChangedListener((AudioRouting.OnRoutingChangedListener) r -> routeMoved(), main);
            return t;
        } catch (Exception e) {
            Log.w(TAG, "no track: " + e);
            return null;
        }
    }

    /** Output frames written and not yet heard. */
    private long pending() {
        AudioTrack t = track;
        if (t == null) return 0;
        long head = t.getPlaybackHeadPosition() & 0xFFFFFFFFL;
        return Math.max(0, written - head);
    }

    // ------------------------------------------------------- the reports

    private void report() {
        short[] heard = new short[4096 * 2];
        long nextReport = 0;
        while (running) {
            long now = SystemClock.uptimeMillis();
            List<Player> list;
            synchronized (this) { list = new ArrayList<>(players.values()); }
            if (connected) {
                long delay = pending();
                for (Player p : list) {
                    if (!p.analyse || p.handle < 0) continue;
                    int n = mixHeard(p.handle, (int) Math.min(delay, Integer.MAX_VALUE), heard);
                    if (n <= 0) continue;
                    byte[] head = ("h " + p.id + " " + n + "\n").getBytes(StandardCharsets.US_ASCII);
                    ByteBuffer out = ByteBuffer.allocate(head.length + n * 4).order(ByteOrder.LITTLE_ENDIAN);
                    out.put(head);
                    for (int i = 0; i < n * 2; i++) out.putShort(heard[i]);
                    sender.send(out.array());
                }
                if (now >= nextReport) {
                    nextReport = now + REPORT_MS;
                    pollVolume();
                    if (!list.isEmpty()) send("r " + reportOf(list, delay));
                }
            }
            SystemClock.sleep(list.isEmpty() ? REPORT_MS : SAMPLES_MS);
        }
    }

    private String reportOf(List<Player> list, long delay) {
        JSONObject report = new JSONObject();
        try {
            boolean waiting = !focused;
            report.put("rate", rate);
            report.put("waiting", waiting);
            JSONArray items = new JSONArray();
            for (Player p : list) items.put(p.report(delay, waiting));
            report.put("players", items);
        } catch (Exception e) {
            Log.w(TAG, "report: " + e);
        }
        return report.toString();
    }

    void release() {
        running = false;
        disconnected();
        try { audio.unregisterAudioDeviceCallback(devices); } catch (Exception ignored) { }
        synchronized (this) { notifyAll(); }
    }

    // ------------------------------------------------------- a sound

    /** One sound the runtime asked for: its decoder thread, its slot in the mix and what it says. */
    private final class Player implements Runnable, StreamSource.Listener {
        final int id;
        final String key, src, host;
        final double start;
        final boolean loop;
        volatile boolean paused, analyse, done, stopped;
        volatile int handle = -1;
        volatile int sourceRate;
        volatile String state = "loading";
        volatile String error = "";
        volatile double duration = -2;   // -1 live, -2 not known
        volatile double base;            // where its first frame is, in seconds
        float gain = 1, preamp = 1, left = 1, right = 1;
        float[] hz = new float[0], q = new float[0], db = new float[0];
        private final JSONObject meta = new JSONObject();
        private volatile StreamSource stream;
        private Thread thread;

        Player(JSONObject play) {
            id = play.optInt("id");
            key = play.optString("key");
            src = play.optString("src");
            host = play.optString("host", "");
            start = Math.max(0, play.optDouble("start", 0));
            loop = play.optBoolean("loop", false);
            base = start;
        }

        void start() {
            thread = new Thread(this, "frame-sound-" + id);
            thread.start();
        }

        /** Its shape and wishes as the runtime said them, applied at once. */
        void shape(JSONObject play) {
            paused = play.optBoolean("paused", false);
            analyse = play.optBoolean("analyse", false);
            gain = (float) play.optDouble("gain", 1);
            preamp = (float) play.optDouble("preamp", 1);
            left = (float) play.optDouble("left", 1);
            right = (float) play.optDouble("right", 1);
            JSONArray bands = play.optJSONArray("bands");
            int n = bands == null ? 0 : Math.min(bands.length(), 10);
            float[] h = new float[n], qs = new float[n], d = new float[n];
            for (int i = 0; i < n; i++) {
                JSONObject band = bands.optJSONObject(i);
                if (band == null) continue;
                h[i] = (float) band.optDouble("hz", 0);
                qs[i] = (float) band.optDouble("q", 0);
                d[i] = (float) band.optDouble("db", 0);
            }
            hz = h;
            q = qs;
            db = d;
            apply();
        }

        private void apply() {
            int h = handle;
            if (h >= 0) mixShape(h, gain, preamp, hz, q, db, hz.length, left, right, paused);
        }

        void stop() {
            stopped = true;
            StreamSource s = stream;
            if (s != null) s.close();
            int h = handle;
            handle = -1;
            if (h >= 0) mixClose(h);
            if (thread != null) thread.interrupt();
        }

        @Override public void said(String name, String genre, int bitrate, String song) {
            synchronized (meta) {
                try {
                    if (!name.isEmpty()) meta.put("name", name);
                    if (!genre.isEmpty()) meta.put("genre", genre);
                    if (bitrate > 0) meta.put("bitrate", bitrate);
                    if (!song.isEmpty()) meta.put("stream", song);
                } catch (Exception ignored) { }
            }
        }

        private void tag(String name, String value) {
            if (value == null || value.trim().isEmpty()) return;
            synchronized (meta) {
                try { meta.put(name, value.trim()); } catch (Exception ignored) { }
            }
        }

        JSONObject report(long delay, boolean waiting) throws Exception {
            JSONObject r = new JSONObject();
            r.put("id", id);
            r.put("state", state);
            int h = handle;
            int sr = sourceRate;
            double time = base;
            if (h >= 0 && sr > 0) {
                long taken = mixTaken(h);
                if (taken > 0) time = base + Math.max(0, taken / (double) sr - delay / (double) rate);
            }
            r.put("time", time);
            if (duration == -1) r.put("duration", JSONObject.NULL);
            else if (duration > 0) r.put("duration", duration);
            if (!error.isEmpty()) r.put("error", error);
            if (waiting && !paused && !done) r.put("note", "Another app is playing: the frame's sound waits for it");
            synchronized (meta) {
                if (meta.length() > 0) r.put("meta", new JSONObject(meta.toString()));
            }
            return r;
        }

        @Override public void run() {
            MediaExtractor extractor = new MediaExtractor();
            MediaCodec codec = null;
            try {
                boolean web = src.startsWith("http://") || src.startsWith("https://");
                if (web) {
                    StreamSource s = new StreamSource(src, host, this);
                    stream = s;
                    if (stopped) return;
                    s.open();
                    extractor.setDataSource(s);
                } else {
                    extractor.setDataSource(src);
                    tags(src);
                }
                int chosen = -1;
                MediaFormat format = null;
                for (int i = 0; i < extractor.getTrackCount(); i++) {
                    MediaFormat f = extractor.getTrackFormat(i);
                    String mime = f.getString(MediaFormat.KEY_MIME);
                    if (mime != null && mime.startsWith("audio/")) {
                        chosen = i;
                        format = f;
                        break;
                    }
                }
                if (chosen < 0) throw new Exception("no sound in it");
                extractor.selectTrack(chosen);
                String mime = format.getString(MediaFormat.KEY_MIME);
                tag("codec", codecOf(mime));
                boolean live = web && stream.live();
                if (live) duration = -1;
                else if (format.containsKey(MediaFormat.KEY_DURATION))
                    duration = format.getLong(MediaFormat.KEY_DURATION) / 1e6;
                if (start > 0 && !live) extractor.seekTo((long) (start * 1e6), MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
                codec = MediaCodec.createDecoderByType(mime);
                codec.configure(format, null, null, 0);
                codec.start();
                decode(extractor, codec, live);
            } catch (Exception e) {
                if (!stopped) {
                    String message = e.getMessage();
                    error = message == null || message.isEmpty() ? "it could not be played" : message;
                    state = "error";
                    Log.w(TAG, "sound " + id + ": " + e);
                }
            } finally {
                if (codec != null) {
                    try { codec.stop(); } catch (Exception ignored) { }
                    codec.release();
                }
                extractor.release();
                StreamSource s = stream;
                if (s != null) s.close();
            }
        }

        private void decode(MediaExtractor extractor, MediaCodec codec, boolean live) throws Exception {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            boolean inputDone = false;
            int channels = 2;
            boolean floats = false;
            boolean first = true;
            long skip = 0;                  // frames before `start`, after a seek to a sync frame
            short[] pcm = new short[0];
            while (!stopped) {
                if (!inputDone) {
                    int in = codec.dequeueInputBuffer(10000);
                    if (in >= 0) {
                        ByteBuffer buffer = codec.getInputBuffer(in);
                        int n = buffer == null ? -1 : extractor.readSampleData(buffer, 0);
                        if (n < 0) {
                            codec.queueInputBuffer(in, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                            inputDone = true;
                        } else {
                            codec.queueInputBuffer(in, 0, n, extractor.getSampleTime(), 0);
                            extractor.advance();
                        }
                    }
                }
                int out = codec.dequeueOutputBuffer(info, 10000);
                if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat f = codec.getOutputFormat();
                    channels = Math.max(1, f.getInteger(MediaFormat.KEY_CHANNEL_COUNT));
                    floats = f.containsKey(MediaFormat.KEY_PCM_ENCODING)
                            && f.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT;
                    int r = f.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    tagNumber("rate", r);
                    tagNumber("channels", channels);
                    if (handle < 0 || r != sourceRate) open(r);
                    continue;
                }
                if (out < 0) continue;
                ByteBuffer data = codec.getOutputBuffer(out);
                boolean end = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                if (data != null && info.size > 0) {
                    if (handle < 0 && sourceRate == 0) {
                        MediaFormat f = codec.getOutputFormat();
                        channels = Math.max(1, f.getInteger(MediaFormat.KEY_CHANNEL_COUNT));
                        open(f.getInteger(MediaFormat.KEY_SAMPLE_RATE));
                    }
                    data.position(info.offset);
                    data.limit(info.offset + info.size);
                    data.order(ByteOrder.nativeOrder());
                    int samples = floats ? info.size / 4 : info.size / 2;
                    int frames = samples / channels;
                    if (pcm.length < frames * 2) pcm = new short[frames * 2];
                    for (int i = 0; i < frames; i++) {
                        int at = i * channels;
                        short l, r;
                        if (floats) {
                            l = clip(data.getFloat(info.offset + at * 4) * 32767f);
                            r = channels > 1 ? clip(data.getFloat(info.offset + (at + 1) * 4) * 32767f) : l;
                        } else {
                            l = data.getShort(info.offset + at * 2);
                            r = channels > 1 ? data.getShort(info.offset + (at + 1) * 2) : l;
                        }
                        pcm[i * 2] = l;
                        pcm[i * 2 + 1] = r;
                    }
                    int from = 0;
                    if (first) {
                        first = false;
                        double at = info.presentationTimeUs / 1e6;
                        if (!live && start > at && sourceRate > 0) skip = Math.round((start - at) * sourceRate);
                        base = live ? start : Math.max(at, start);
                    }
                    if (skip > 0) {
                        int drop = (int) Math.min(skip, frames);
                        skip -= drop;
                        from = drop;
                    }
                    if (!feed(pcm, from, frames)) break;
                }
                codec.releaseOutputBuffer(out, false);
                if (end) {
                    if (loop && !live && !stopped) {
                        // Again from its start: the runtime keeps the time going on and wraps it.
                        extractor.seekTo(0, MediaExtractor.SEEK_TO_CLOSEST_SYNC);
                        codec.flush();
                        inputDone = false;
                        continue;
                    }
                    int h = handle;
                    if (h >= 0) mixMark(h, 1);
                    while (!stopped && handle >= 0 && !mixDrained(handle)) SystemClock.sleep(50);
                    if (!stopped) {
                        state = "ended";
                        done = true;
                    }
                    return;
                }
            }
        }

        private void open(int r) throws Exception {
            int old = handle;
            if (old >= 0) mixClose(old);
            sourceRate = r;
            int h = mixOpen(key, r);
            if (h < 0) throw new Exception("the frame plays as many sounds as it can");
            handle = h;
            apply();
        }

        /** Its frames into its ring, waiting while the ring is full: false once it is gone. */
        private boolean feed(short[] pcm, int from, int frames) {
            int at = from;
            while (at < frames && !stopped) {
                int h = handle;
                if (h < 0) return false;
                int n = mixWrite(h, pcm, at, frames - at);
                if (n < 0) return false;
                at += n;
                if (n > 0 && "loading".equals(state)) state = "playing";
                if (at < frames) SystemClock.sleep(paused ? 50 : 10);
            }
            return !stopped;
        }

        private void tagNumber(String name, int value) {
            if (value <= 0) return;
            synchronized (meta) {
                try { meta.put(name, value); } catch (Exception ignored) { }
            }
        }

        /** A file's own tags, as Android reads them. */
        private void tags(String path) {
            MediaMetadataRetriever retriever = new MediaMetadataRetriever();
            try {
                retriever.setDataSource(path);
                tag("title", retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE));
                tag("artist", retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST));
                tag("album", retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM));
                tag("genre", retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_GENRE));
                tag("date", retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_YEAR));
                String track = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_CD_TRACK_NUMBER);
                tag("track", track);
                String bitrate = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE);
                if (bitrate != null) {
                    try { tagNumber("bitrate", Integer.parseInt(bitrate.trim()) / 1000); }
                    catch (NumberFormatException ignored) { }
                }
            } catch (Exception e) {
                // No tags: it plays the same.
            } finally {
                try { retriever.release(); } catch (Exception ignored) { }
            }
        }
    }

    private static short clip(float v) {
        return (short) Math.max(-32768, Math.min(32767, Math.round(v)));
    }

    private static String codecOf(String mime) {
        if (mime == null) return "";
        switch (mime.toLowerCase(Locale.ROOT)) {
            case "audio/mpeg": return "mp3";
            case "audio/mp4a-latm": return "aac";
            case "audio/flac": return "flac";
            case "audio/opus": return "opus";
            case "audio/vorbis": return "vorbis";
            case "audio/raw": return "pcm";
            default: return mime.substring(mime.indexOf('/') + 1);
        }
    }
}
