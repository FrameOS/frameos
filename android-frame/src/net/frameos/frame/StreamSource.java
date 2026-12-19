package net.frameos.frame;

import android.media.MediaDataSource;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * A sound over http(s) for MediaExtractor (docs/audio.md "The Android
 * frame"), read by our own client rather than Android's for two reasons: a
 * cloud frame's runtime checked the address and pinned it (spawn_guard.nim),
 * so the connect goes to that address with the name said in Host and in TLS
 * and checked against the certificate, and nowhere else; and an internet
 * radio's song is in the stream (ICY metadata), taken out here before the
 * decoder sees the bytes.
 *
 * What was read is kept: the head of the stream (a decoder looks at it again)
 * and a window behind the newest byte. A file that says its length and takes
 * ranges is read again from where the decoder asks; a live stream only goes
 * on.
 */
final class StreamSource extends MediaDataSource {
    private static final int HEAD = 64 * 1024;
    private static final int WINDOW = 1024 * 1024;
    private static final int REDIRECTS = 5;
    private static final int TIMEOUT_MS = 15000;

    /** What a radio says of itself and of the song: docs/audio.md "What a sound says of itself". */
    interface Listener {
        void said(String name, String genre, int bitrate, String song);
    }

    private final String url;
    private final String pinnedHost; // the name to say where `url` names the pinned address; null none
    private final Listener listener;

    private Socket socket;
    private InputStream in;
    private boolean chunked;
    private long chunkLeft;
    private int metaInt;              // bytes of sound between ICY metadata, 0 none
    private int metaLeft;
    private long length = -1;         // the whole file's, -1 live or unknown
    private boolean ranges;
    private volatile boolean closed;
    private String name = "", genre = "", song = "";
    private int bitrate;
    String contentType = "";          // as the server said it

    private final byte[] head = new byte[HEAD];
    private int headLen;
    private final byte[] window = new byte[WINDOW];
    private long windowStart;         // the stream position of window[0]
    private int windowLen;
    private long readTo;              // the stream position the connection is at
    private boolean ended;

    StreamSource(String url, String pinnedHost, Listener listener) {
        this.url = url;
        this.pinnedHost = pinnedHost == null || pinnedHost.isEmpty() ? null : pinnedHost;
        this.listener = listener;
    }

    /** Connects and reads the response's head: call before the extractor. */
    synchronized void open() throws IOException {
        connect(0);
    }

    boolean live() { return length < 0; }

    private void connect(long from) throws IOException {
        String target = url;
        for (int hop = 0; hop <= REDIRECTS; hop++) {
            URI uri;
            try {
                uri = new URI(target);
            } catch (Exception e) {
                throw new IOException("not a URL");
            }
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) throw new IOException("only http(s)");
            String host = uri.getHost();
            if (host == null) throw new IOException("no host");
            int port = uri.getPort() > 0 ? uri.getPort() : scheme.equals("https") ? 443 : 80;
            // The name said: the one the runtime pinned an address for, else the URL's own.
            String said = pinnedHost != null ? pinnedHost : host;
            dropConnection();
            Socket plain = new Socket();
            plain.connect(new InetSocketAddress(host, port), TIMEOUT_MS);
            plain.setSoTimeout(TIMEOUT_MS);
            socket = plain;
            if (scheme.equals("https")) {
                SSLSocket tls = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                        .createSocket(plain, said, port, true);
                tls.startHandshake();
                if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(said, tls.getSession())) {
                    tls.close();
                    throw new IOException("its certificate is not for " + said);
                }
                socket = tls;
            }
            String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
            if (uri.getRawQuery() != null) path += "?" + uri.getRawQuery();
            boolean defaultPort = port == (scheme.equals("https") ? 443 : 80);
            StringBuilder ask = new StringBuilder();
            ask.append("GET ").append(path).append(" HTTP/1.1\r\n");
            ask.append("Host: ").append(said).append(defaultPort ? "" : ":" + port).append("\r\n");
            ask.append("User-Agent: FrameOS\r\n");
            ask.append("Accept: */*\r\n");
            ask.append("Icy-MetaData: 1\r\n");
            ask.append("Connection: close\r\n");
            if (from > 0) ask.append("Range: bytes=").append(from).append("-\r\n");
            ask.append("\r\n");
            OutputStream out = socket.getOutputStream();
            out.write(ask.toString().getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            in = new java.io.BufferedInputStream(socket.getInputStream(), 16384);

            String status = line();
            if (status == null) throw new IOException("no answer");
            int code = 0;
            String[] parts = status.split(" ");
            if (parts.length >= 2) {
                try { code = Integer.parseInt(parts[1]); } catch (NumberFormatException ignored) { }
            }
            String location = null;
            long contentLength = -1;
            chunked = false;
            metaInt = 0;
            String header;
            while ((header = line()) != null && !header.isEmpty()) {
                int colon = header.indexOf(':');
                if (colon <= 0) continue;
                String key = header.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String value = header.substring(colon + 1).trim();
                switch (key) {
                    case "location": location = value; break;
                    case "content-length":
                        try { contentLength = Long.parseLong(value); } catch (NumberFormatException ignored) { }
                        break;
                    case "transfer-encoding": chunked = value.toLowerCase(Locale.ROOT).contains("chunked"); break;
                    case "accept-ranges": ranges = value.toLowerCase(Locale.ROOT).contains("bytes"); break;
                    case "content-type": contentType = value; break;
                    case "icy-metaint":
                        try { metaInt = Integer.parseInt(value); } catch (NumberFormatException ignored) { }
                        break;
                    case "icy-name": name = value; break;
                    case "icy-genre": genre = value; break;
                    case "icy-br":
                        try { bitrate = Integer.parseInt(value.split(",")[0].trim()); }
                        catch (NumberFormatException ignored) { }
                        break;
                    default: break;
                }
            }
            if (code >= 300 && code < 400 && location != null) {
                String next = uri.resolve(location).toString();
                URI nextUri;
                try { nextUri = new URI(next); } catch (Exception e) { throw new IOException("a bad redirect"); }
                // A pinned address is the only one the runtime checked: a
                // redirect elsewhere is not followed.
                if (pinnedHost != null && !host.equalsIgnoreCase(nextUri.getHost())) {
                    throw new IOException("it redirects to another host, which this frame's network rules do not let it follow");
                }
                target = next;
                continue;
            }
            if (code == 206 && from > 0) {
                readTo = from;
                metaLeft = metaInt;
                chunkLeft = 0;
                return;
            }
            if (code != 200) throw new IOException("the server answered " + code);
            if (from > 0) throw new IOException("the server cannot start part way");
            // A radio sends its sound with no length; a file says it.
            length = metaInt > 0 || chunked ? -1 : contentLength;
            readTo = 0;
            metaLeft = metaInt;
            chunkLeft = 0;
            if (listener != null) listener.said(name, genre, bitrate, song);
            return;
        }
        throw new IOException("too many redirects");
    }

    private String line() throws IOException {
        StringBuilder b = new StringBuilder();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') return b.toString();
            if (c != '\r') b.append((char) c);
            if (b.length() > 8192) throw new IOException("a header too long");
        }
        return b.length() > 0 ? b.toString() : null;
    }

    /** The body's bytes, chunks and ICY metadata taken out: -1 at its end. */
    private int body(byte[] to, int off, int len) throws IOException {
        if (chunked) {
            if (chunkLeft == 0) {
                String size = line();
                if (size != null && size.isEmpty()) size = line(); // the CRLF after a chunk
                if (size == null) return -1;
                int semi = size.indexOf(';');
                try {
                    chunkLeft = Long.parseLong((semi >= 0 ? size.substring(0, semi) : size).trim(), 16);
                } catch (NumberFormatException e) {
                    throw new IOException("a bad chunk");
                }
                if (chunkLeft == 0) return -1;
            }
            len = (int) Math.min(len, chunkLeft);
        }
        int got = in.read(to, off, len);
        if (got > 0 && chunked) chunkLeft -= got;
        return got;
    }

    private int sound(byte[] to, int off, int len) throws IOException {
        if (metaInt <= 0) return body(to, off, len);
        while (metaLeft == 0) {
            byte[] one = new byte[1];
            if (body(one, 0, 1) < 0) return -1;
            int size = (one[0] & 0xFF) * 16;
            if (size > 0) {
                byte[] meta = new byte[size];
                int at = 0;
                while (at < size) {
                    int got = body(meta, at, size - at);
                    if (got < 0) return -1;
                    at += got;
                }
                heardMeta(new String(meta, StandardCharsets.UTF_8));
            }
            metaLeft = metaInt;
        }
        int got = body(to, off, Math.min(len, metaLeft));
        if (got > 0) metaLeft -= got;
        return got;
    }

    private void heardMeta(String meta) {
        // StreamTitle='Artist - Song';StreamUrl='...';
        int at = meta.indexOf("StreamTitle='");
        if (at < 0) return;
        at += "StreamTitle='".length();
        int end = meta.indexOf("';", at);
        if (end < 0) end = meta.lastIndexOf('\'');
        if (end < at) return;
        String title = meta.substring(at, end).trim();
        if (title.equals(song)) return;
        song = title;
        if (listener != null) listener.said(name, genre, bitrate, song);
    }

    /** Reads on until `position` is in the window, or the stream ended. */
    private void fill(long position) throws IOException {
        byte[] buffer = new byte[16384];
        while (!ended && !closed && readTo <= position) {
            int got = sound(buffer, 0, buffer.length);
            if (got < 0) {
                ended = true;
                break;
            }
            keep(buffer, got);
        }
    }

    private void keep(byte[] data, int n) {
        if (readTo < HEAD) {
            int take = (int) Math.min(n, HEAD - readTo);
            System.arraycopy(data, 0, head, (int) readTo, take);
            headLen = (int) Math.max(headLen, readTo + take);
        }
        if (windowLen + n > WINDOW) {
            int drop = windowLen + n - WINDOW;
            System.arraycopy(window, drop, window, 0, windowLen - drop);
            windowLen -= drop;
            windowStart += drop;
        }
        if (windowLen == 0) windowStart = readTo;
        System.arraycopy(data, 0, window, windowLen, n);
        windowLen += n;
        readTo += n;
    }

    @Override public synchronized int readAt(long position, byte[] buffer, int offset, int size) throws IOException {
        if (closed) return -1;
        if (size <= 0) return 0;
        if (length >= 0 && position >= length) return -1;
        if (position < headLen && (position < windowStart || windowLen == 0)) {
            int n = (int) Math.min(size, headLen - position);
            System.arraycopy(head, (int) position, buffer, offset, n);
            return n;
        }
        if (position < windowStart || position > readTo + WINDOW) {
            // Behind what is kept, or far ahead: a file that takes ranges is
            // read again from there; a live stream has nothing more.
            if (length < 0 || !ranges) return -1;
            connect(position);
            windowLen = 0;
            windowStart = position;
            ended = false;
        }
        fill(position);
        if (position >= windowStart + windowLen) return -1;
        int at = (int) (position - windowStart);
        int n = Math.min(size, windowLen - at);
        System.arraycopy(window, at, buffer, offset, n);
        return n;
    }

    @Override public long getSize() { return length; }

    private void dropConnection() {
        Socket s = socket;
        socket = null;
        if (s != null) {
            try { s.close(); } catch (IOException ignored) { }
        }
    }

    /** Also from another thread, to end a read that waits on the network. */
    @Override public void close() {
        closed = true;
        Socket s = socket;
        if (s != null) {
            try { s.close(); } catch (IOException ignored) { }
        }
    }
}
