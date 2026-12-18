package cn.yunjiuzhang.billing;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** UI thread only. Camera trips can span port lifetimes, never document or claim lifetimes. */
final class PhotoSession {
    static final String TOKEN = "YJZPhoto/1";
    static final int TTL_MS = 180000;
    static final int MAX_BYTES = 24 * 1024 * 1024;
    private static final Pattern COMMAND = Pattern.compile("(photo|photo-read|photo-cancel):([0-9a-f]{32})");
    enum Error { CANCELLED, UNAVAILABLE, EMPTY, INVALID, BUSY, FAILED }
    interface Host {
        long now();
        MicrophonePolicy.State state();
        boolean send(String message);
        void launch(Job job);
        void recognize(Job job);
        void dispose(Job job);
    }
    static final class Job {
        final String id;
        final long auth, document, started;
        volatile boolean discarded;
        boolean camera = true, processing, reader = true;
        String result;
        Error error;

        Job(String id, MicrophonePolicy.State binding, long now) {
            this.id = id;
            auth = binding.authorization;
            document = binding.page;
            started = now;
        }
    }

    private final Host host;
    private final OriginPolicy origin;
    private Job active;

    PhotoSession(Host host, OriginPolicy origin) {
        this.host = host;
        this.origin = origin;
    }

    void command(String message, boolean tap) {
        if (message == null || message.length() > 45) return;
        Matcher parsed = COMMAND.matcher(message);
        if (!parsed.matches()) return;
        String verb = parsed.group(1), id = parsed.group(2);
        MicrophonePolicy.State binding = host.state();
        if (!HoldSession.allowed(origin, binding)) return;
        if (active != null && !matches(active, binding)) invalidate();
        if ("photo".equals(verb)) {
            if (active != null) {
                if (!active.id.equals(id)) host.send(error(id, Error.BUSY));
                return;
            }
            if (!tap) { host.send(error(id, Error.INVALID)); return; }
            Job job = new Job(id, binding, host.now());
            active = job;
            if (!host.send("photo-started:" + id)) { invalidate(); return; }
            host.launch(job);
        } else if (active != null && active.id.equals(id)) {
            if ("photo-cancel".equals(verb)) {
                invalidate();
                host.send(error(id, Error.CANCELLED));
            } else {
                active.reader = true;
                pump(active);
            }
        }
    }

    private boolean matches(Job job, MicrophonePolicy.State state) {
        long age = host.now() - job.started;
        return age >= 0 && age < TTL_MS && job.auth == state.authorization && job.document == state.page;
    }

    void cameraReturned(Job job, Error error) {
        if (job != active || !job.camera) return;
        job.camera = false;
        job.error = error;
        pump(job);
    }

    void recognized(Job job, String text, Error error) {
        if (job != active || !job.processing) return;
        job.processing = false;
        if (error == null) {
            if (text == null) error = Error.EMPTY;
            else if (text.length() > 16384 || invalidText(text)) error = Error.INVALID;
            else {
                job.result = text.replace("\r\n", "\n").replace('\r', '\n').trim();
                if (job.result.isEmpty()) error = Error.EMPTY;
            }
        }
        job.error = error;
        pump(job);
    }

    private static boolean invalidText(String text) {
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if ((c < 32 && c != '\r' && c != '\n' && c != '\t') || c == 127
                    || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
        }
        return false;
    }

    private void pump(Job job) {
        if (job != active || !job.reader || job.camera || job.processing) return;
        MicrophonePolicy.State state = host.state();
        if (state == null) { disconnect(); return; }
        if (!HoldSession.allowed(origin, state) || !matches(job, state)) { invalidate(); return; }
        if (job.error == null && job.result == null) {
            job.processing = true;
            host.recognize(job);
            return;
        }
        String response = job.error == null ? "photo-result:" + job.id + ":" + job.result : error(job.id, job.error);
        if (host.send(response)) invalidate();
        else disconnect();
    }

    private static String error(String id, Error code) { return "photo-error:" + id + ":" + code.name(); }
    void disconnect() { if (active != null) active.reader = false; }
    void expire(Job job) {
        if (active != job) return;
        boolean notify = job.reader;
        invalidate();
        if (notify) host.send(error(job.id, Error.CANCELLED));
    }
    void invalidate() {
        Job job = active;
        if (job == null) return;
        active = null;
        job.discarded = true;
        job.result = null;
        host.dispose(job);
    }

    static boolean validLength(long size) { return size > 0 && size <= MAX_BYTES; }

    static int[] targetSize(int width, int height) {
        int longest = Math.max(width, height);
        if (Math.min(width, height) < 16 || longest > 16384 || (long) width * height > 100000000L) return null;
        if (longest <= 1920) return new int[]{width, height};
        return new int[]{Math.max(1, Math.round(width * 1920f / longest)),
                Math.max(1, Math.round(height * 1920f / longest))};
    }
}
