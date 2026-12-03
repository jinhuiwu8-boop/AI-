package cn.yunjiuzhang.billing;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.zip.CRC32;

/** Pure Java transaction, transport and provider ports allow offline fault testing. */
final class AlbumSave {
    interface Authority { boolean current(); }
    interface Source { Reply open(String path, String cookie) throws Exception; }
    interface Reply extends AutoCloseable {
        int status(); String contentType(); long length(); InputStream stream() throws Exception;
        void close();
    }
    interface Store {
        Object insert(String fileName) throws Exception;
        OutputStream open(Object row) throws Exception;
        void publish(Object row) throws Exception;
        void delete(Object row) throws Exception;
    }
    static final class Failure extends Exception {
        final String code;
        Failure(String code) { super(code); this.code = code; }
    }
    private final Source source;
    private final Store store;
    private volatile boolean busy;
    private final java.util.concurrent.atomic.AtomicLong epoch = new java.util.concurrent.atomic.AtomicLong();
    AlbumSave(Source source, Store store) { this.source = source; this.store = store; }

    synchronized long begin() {
        if (busy) return -1;
        busy = true;
        return epoch.incrementAndGet();
    }
    void cancel() { epoch.incrementAndGet(); }
    boolean active(long ticket) { return busy && epoch.get() == ticket; }
    boolean latest(long ticket) { return epoch.get() == ticket; }
    private void require(long ticket, Authority authority) throws Failure {
        if (!active(ticket) || !authority.current() || Thread.currentThread().isInterrupted()) throw new Failure("CANCELLED");
    }

    void save(long ticket, AlbumPolicy.Document document, String cookie, Authority authority) throws Failure {
        Object row = null;
        boolean committed = false;
        try {
            require(ticket, authority);
            if (cookie == null || !cookie.equals(AlbumPolicy.sessionCookie(cookie))) throw new Failure("AUTH_REQUIRED");
            byte[] png;
            try (Reply reply = source.open(document.path(), cookie)) {
                require(ticket, authority);
                if (reply.status() == 401 || reply.status() == 403) throw new Failure("AUTH_REQUIRED");
                if (reply.status() != 200) throw new Failure("HTTP_REJECTED");
                String type = reply.contentType();
                if (type == null || !"image/png".equalsIgnoreCase(type.split(";", 2)[0].trim())) throw new Failure("INVALID_PNG");
                if (reply.length() > AlbumPolicy.MAX_BYTES) throw new Failure("TOO_LARGE");
                try (InputStream input = reply.stream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                    if (input == null) throw new Failure("INVALID_PNG");
                    byte[] buffer = new byte[8192];
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        require(ticket, authority);
                        if (bytes.size() + count > AlbumPolicy.MAX_BYTES) throw new Failure("TOO_LARGE");
                        bytes.write(buffer, 0, count);
                    }
                    png = bytes.toByteArray();
                }
                if (reply.length() >= 0 && reply.length() != png.length) throw new Failure("INVALID_PNG");
            }
            if (!validPng(png)) throw new Failure("INVALID_PNG");
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(png);
            StringBuilder actual = new StringBuilder();
            for (byte value : digest) actual.append(String.format(java.util.Locale.ROOT, "%02x", value & 255));
            if (!actual.toString().equals(document.sha256)) throw new Failure("DIGEST_MISMATCH");
            require(ticket, authority);
            row = store.insert(document.fileName());
            if (row == null) throw new IOException("No pending row");
            try (OutputStream output = store.open(row)) {
                if (output == null) throw new IOException("No output stream");
                for (int offset = 0; offset < png.length; offset += 8192) {
                    require(ticket, authority);
                    output.write(png, offset, Math.min(8192, png.length - offset));
                }
                output.flush();
            }
            // Never make the UI cancellation wait for provider I/O. If invalidation
            // races with publish, roll the row back and never acknowledge success.
            require(ticket, authority);
            store.publish(row);
            require(ticket, authority);
            committed = true;
        } catch (Failure failure) { throw failure; }
        catch (Exception failure) { throw new Failure("SAVE_FAILED"); }
        finally {
            try {
                if (row != null && !committed) store.delete(row);
            } catch (Exception cleanupFailure) {
                // Provider state is uncertain; never report success when cleanup fails.
                throw new Failure("CLEANUP_FAILED");
            } finally { synchronized (this) { busy = false; } }
        }
    }

    /** PNG signature, ordered chunks and CRCs; never decode a potentially huge bitmap. */
    static boolean validPng(byte[] png) {
        if (png == null || png.length < 57 || png.length > AlbumPolicy.MAX_BYTES
                || !Arrays.equals(Arrays.copyOf(png, 8), new byte[] {(byte)137,80,78,71,13,10,26,10})) return false;
        int offset = 8;
        boolean header = false, data = false;
        while (offset <= png.length - 12) {
            long size = unsigned(png, offset);
            if (size > png.length - offset - 12) return false;
            int length = (int) size;
            String name = new String(png, offset + 4, 4, java.nio.charset.StandardCharsets.US_ASCII);
            if (!name.matches("[A-Za-z]{4}")) return false;
            CRC32 crc = new CRC32(); crc.update(png, offset + 4, length + 4);
            if (crc.getValue() != unsigned(png, offset + 8 + length)) return false;
            if (!header) {
                if (!"IHDR".equals(name) || length != 13 || unsigned(png, offset + 8) == 0
                        || unsigned(png, offset + 12) == 0) return false;
                int depth = png[offset + 16] & 255, color = png[offset + 17] & 255;
                if (!((color == 0 && (depth == 1 || depth == 2 || depth == 4 || depth == 8 || depth == 16))
                        || (color == 3 && (depth == 1 || depth == 2 || depth == 4 || depth == 8))
                        || ((color == 2 || color == 4 || color == 6) && (depth == 8 || depth == 16)))
                        || png[offset + 18] != 0 || png[offset + 19] != 0
                        || (png[offset + 20] != 0 && png[offset + 20] != 1)) return false;
                header = true;
            } else if ("IHDR".equals(name)) return false;
            if ("IDAT".equals(name) && length > 0) data = true;
            if ("IEND".equals(name)) return header && data && length == 0 && offset + 12 == png.length;
            offset += length + 12;
        }
        return false;
    }
    private static long unsigned(byte[] bytes, int offset) {
        return ((long)(bytes[offset] & 255) << 24) | ((long)(bytes[offset + 1] & 255) << 16)
                | ((long)(bytes[offset + 2] & 255) << 8) | (bytes[offset + 3] & 255);
    }
}
