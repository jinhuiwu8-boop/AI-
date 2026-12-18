package cn.yunjiuzhang.billing;

import java.util.Arrays;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** One port, one authorized top-level document. State transitions run on the UI thread. */
final class HoldSession {
    static final String TOKEN = "YJZHold/1";
    static final String PORT = "YJZ_HOLD_PORT_V1";
    static final int FRESH_MS = 750, FINISH_MS = 1000, LIMIT_MS = 60000;
    private static final Pattern COMMAND = Pattern.compile("(start|stop|cancel):([0-9a-f]{32})");

    enum Error { DENIED, RETRY, BUSY, UNAVAILABLE, SHORT, SILENT, LIMIT, CANCELLED }
    interface Host {
        long now();
        MicrophonePolicy.State state();
        boolean permitted();
        void askPermission(String id);
        void launch(Take take);
        void send(String message);
    }

    /** Only the worker reads these transitions off thread. Never reuse a Take, even for identical IDs. */
    static final class Take {
        static final int HELD = 0, RELEASED = 1, COMMITTED = 2, CANCELLED = 3;
        final String id;
        final long down;
        volatile int phase = HELD;
        volatile long up, checked;
        private byte[] queued;

        Take(String id, long down, long now) { this.id = id; this.down = down; checked = now; }
        boolean fresh(long now) { return phase == HELD && now >= down && now - down <= FRESH_MS; }
        synchronized boolean queue(byte[] encoded) {
            if (phase != COMMITTED) { Arrays.fill(encoded, (byte) 0); return false; }
            queued = encoded;
            return true;
        }
        synchronized byte[] consume() {
            byte[] value = queued;
            queued = null;
            return value;
        }
        synchronized void discard() {
            phase = CANCELLED;
            if (queued != null) Arrays.fill(queued, (byte) 0);
            queued = null;
        }
    }

    private final Host host;
    private final OriginPolicy origin;
    private final long auth, page;
    private boolean closed;
    private long down = -1;
    private long tapUp = -1;
    private boolean moved;
    private Take active;

    HoldSession(Host host, OriginPolicy origin, MicrophonePolicy.State binding) {
        this.host = host;
        this.origin = origin;
        auth = binding.authorization;
        page = binding.page;
    }

    static boolean allowed(OriginPolicy origin, MicrophonePolicy.State state) {
        return origin != null && MicrophonePolicy.eligible(origin, state, origin.normalizedOrigin(),
                new String[] { MicrophonePolicy.AUDIO_CAPTURE });
    }

    boolean current() {
        if (closed) return false;
        MicrophonePolicy.State state = host.state();
        if (!allowed(origin, state) || auth != state.authorization || page != state.page) close();
        return !closed;
    }

    void down(long when) {
        cancel();
        moved = false;
        long now = host.now();
        if (current() && when >= 0 && when <= now && now - when <= FRESH_MS) down = when;
    }

    void moved() { moved = true; tapUp = -1; }

    /** A real, unused tap can authorize one photo only after release. Never convert voice into a tap. */
    boolean consumeTap() {
        long released = tapUp;
        tapUp = -1;
        long now = host.now();
        return current() && active == null && down < 0 && released >= 0 && now >= released
                && now - released <= FRESH_MS;
    }

    void up(long originalDown, long when) {
        if (!current()) return;
        if (down < 0 || originalDown != down || when < down || when > host.now()) { cancel(); return; }
        down = -1;
        if (active == null) {
            if (!moved && when - originalDown <= 1500) tapUp = when;
            return;
        }
        if (when - active.down >= LIMIT_MS) { fail(active, Error.LIMIT); return; }
        active.up = when;
        active.phase = Take.RELEASED;
        check();
    }

    void command(String message) {
        if (message == null || message.length() > 39 || !current()) return;
        Matcher command = COMMAND.matcher(message);
        if (!command.matches()) return;
        String verb = command.group(1), id = command.group(2);
        if ("start".equals(verb)) {
            tapUp = -1;
            if (active != null) {
                if (!id.equals(active.id)) error(id, Error.BUSY);
                return;
            }
            long now = host.now();
            if (down < 0 || now < down || now - down > FRESH_MS) { down = -1; error(id, Error.RETRY); return; }
            if (!host.permitted()) {
                down = -1;
                host.askPermission(id); // No pending operation may resume after the dialog.
                return;
            }
            active = new Take(id, down, now);
            host.launch(active);
        } else if (active != null && active.id.equals(id)) {
            if ("cancel".equals(verb)) { cancel(); return; }
            if (active.phase == Take.COMMITTED) return;
            if (active.phase != Take.RELEASED || host.now() - active.up >= FINISH_MS) { cancel(); return; }
            active.phase = Take.COMMITTED;
        }
    }

    boolean check() {
        if (!current() || active == null) return false;
        long now = host.now();
        if (!host.permitted()) fail(active, Error.DENIED);
        else if (active.phase == Take.HELD && now - active.down >= LIMIT_MS) fail(active, Error.LIMIT);
        else if (active.phase == Take.RELEASED && now - active.up >= FINISH_MS) cancel();
        else active.checked = now;
        return active != null;
    }

    void started(Take take) {
        if (active == take && check() && take.phase == Take.HELD) host.send("started:" + take.id);
    }

    void audio(Take take) {
        if (active != take || !check() || take.phase != Take.COMMITTED) { take.discard(); return; }
        byte[] encoded = take.consume();
        if (encoded == null) { fail(take, Error.UNAVAILABLE); return; }
        clear();
        try { host.send("audio:" + take.id + ":" + new String(encoded, java.nio.charset.StandardCharsets.US_ASCII)); }
        finally { Arrays.fill(encoded, (byte) 0); }
    }

    void fail(Take take, Error reason) {
        if (active != take || !current()) return;
        clear();
        error(take.id, reason);
    }

    void cancel() {
        tapUp = -1;
        if (active != null) fail(active, Error.CANCELLED);
        else down = -1;
    }

    private void error(String id, Error reason) { host.send("error:" + id + ":" + reason.name()); }

    private void clear() {
        tapUp = -1;
        down = -1;
        if (active != null) active.discard();
        active = null;
    }

    void close() { closed = true; clear(); }
}
