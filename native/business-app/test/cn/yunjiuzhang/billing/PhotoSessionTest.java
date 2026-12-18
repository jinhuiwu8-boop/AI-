package cn.yunjiuzhang.billing;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import cn.yunjiuzhang.billing.PhotoSession.Job;
import cn.yunjiuzhang.billing.PhotoSession.Error;

/** Exercises the native protocol without Android, an actual camera, image data or OCR models. */
public final class PhotoSessionTest {
    private static final OriginPolicy ORIGIN = OriginPolicy.fromBuildOrigin("https://trial.invalid");
    private static final String TOP = ORIGIN.normalizedOrigin() + "/mobile#create";
    private static final String ID = "0123456789abcdef0123456789abcdef";
    private static final String OTHER = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static int checks;
    private static void check(boolean value, String reason) {
        if (!value) throw new AssertionError(reason);
        checks++;
    }
    private static final class Fake implements PhotoSession.Host {
        long now = 3000, auth = 1, doc = 7;
        String top = TOP;
        boolean foreground = true, loaded = true, cookie = true, connected = true;
        int cameras, recognitions, disposals;
        Job job;
        final List<String> output = new ArrayList<>();
        final PhotoSession session = new PhotoSession(this, ORIGIN);

        public long now() { return now; }
        public MicrophonePolicy.State state() {
            return !foreground ? null : new MicrophonePolicy.State(true, cookie, true, loaded, top, auth, doc);
        }
        public boolean send(String message) {
            if (connected) output.add(message);
            return connected;
        }
        public void launch(Job next) { cameras++; job = next; }
        public void recognize(Job next) { recognitions++; }
        public void dispose(Job next) { disposals++; }
        String last() { return output.get(output.size() - 1); }
        void photo() { session.command("photo:" + ID, true); }
        void read() { session.command("photo-read:" + ID, false); }
        void pause() { foreground = false; session.disconnect(); }
        void camera() { session.cameraReturned(job, null); }
        void text() { session.recognized(job, "  示例客户\r\n2 瓶: 10.00 ", null); }
    }

    private static void taps() {
        Fake f = new Fake();
        HoldSession.Host host = new HoldSession.Host() {
            public long now() { return f.now; }
            public MicrophonePolicy.State state() { return f.state(); }
            public boolean permitted() { return true; }
            public void askPermission(String id) { throw new AssertionError(); }
            public void launch(HoldSession.Take take) { }
            public void send(String message) { }
        };
        HoldSession touch = new HoldSession(host, ORIGIN, f.state());
        check(!touch.consumeTap(), "no touch");
        touch.down(f.now);
        check(!touch.consumeTap(), "still down");
        touch.up(f.now, f.now);
        check(touch.consumeTap() && !touch.consumeTap(), "one completed touch only");
        touch.down(f.now);
        touch.moved();
        touch.up(f.now, f.now);
        check(!touch.consumeTap(), "drag");
        touch.down(f.now);
        touch.up(f.now, f.now);
        f.now += 751;
        check(!touch.consumeTap(), "stale release");
        touch.down(f.now);
        touch.up(f.now, f.now);
        touch.cancel();
        check(!touch.consumeTap(), "cancelled touch");
        touch.down(f.now);
        touch.command("start:" + ID);
        touch.up(f.now, f.now);
        check(!touch.consumeTap(), "never borrow a voice gesture");
        touch.down(f.now);
        touch.up(f.now, f.now);
        f.doc++;
        check(!touch.consumeTap(), "tap bound to current page");
    }

    private static void commands() {
        for (String bad : new String[] {null, "photo:", "PHOTO:" + ID, "photo:" + ID.toUpperCase(),
                "photo:" + ID.substring(1), "photo:" + ID + "0", "photo:" + ID + "\n",
                "photo:" + ID + ":file", "photo:content://x", "photo-read:" + ID, "photo-cancel:" + ID}) {
            Fake f = new Fake();
            f.session.command(bad, true);
            check(f.cameras == 0 && f.recognitions == 0, "invalid command");
        }
        Fake f = new Fake();
        f.session.command("photo:" + ID, false);
        check(f.cameras == 0 && f.last().equals("photo-error:" + ID + ":INVALID"), "requires tap");
        f.photo();
        f.photo();
        check(f.cameras == 1 && f.last().equals("photo-started:" + ID), "idempotent start");
        f.session.command("photo:" + OTHER, true);
        check(f.cameras == 1 && f.last().endsWith(":BUSY"), "only one camera");
        f.session.command("photo-cancel:" + OTHER, false);
        check(!f.job.discarded, "foreign cancellation");
        f.session.command("photo-cancel:" + ID, false);
        f.camera();
        check(f.job.discarded && f.disposals == 1 && f.recognitions == 0, "camera cancelled");
        f = new Fake();
        f.connected = false;
        f.photo();
        check(f.cameras == 0 && f.disposals == 1, "broken channel");
        for (int i = 0; i < 6; i++) {
            f = new Fake();
            if (i == 0) f.loaded = false;
            if (i == 1) f.foreground = false;
            if (i == 2) f.cookie = false;
            if (i == 3) f.top = TOP + "?q";
            if (i == 4) f.top = TOP.replace("trial", "other");
            if (i == 5) f.top = TOP.replace("create", "orders");
            f.photo();
            check(f.cameras == 0, "requires a claimed visible create page");
        }
    }
    private static void lifecycle() {
        Fake f = new Fake();
        f.photo();
        f.pause();
        f.camera();
        f.read();
        check(f.recognitions == 0, "not running while suspended");
        f.foreground = true;
        f.session.command("photo-read:" + OTHER, false);
        check(f.recognitions == 0, "wrong read");
        f.read();
        f.read();
        f.camera();
        check(f.recognitions == 1, "one inference");
        f.pause();
        f.text();
        check(f.output.size() == 1, "no background delivery");
        f.foreground = true;
        f.read();
        f.read();
        check(f.output.size() == 2 && f.last().equals("photo-result:" + ID + ":示例客户\n2 瓶: 10.00"),
                "read only once, multiline and colon preserved");
        check(f.disposals == 1 && f.job.result == null, "release result");
        f = new Fake();
        f.photo();
        f.pause();
        f.foreground = true;
        f.read();
        f.camera();
        f.text();
        check(f.recognitions == 1 && f.last().startsWith("photo-result:"), "read before activity result");
        for (int i = 0; i < 8; i++) {
            f = new Fake();
            f.photo();
            f.camera();
            if (i == 0) f.auth++;
            if (i == 1) f.doc++;
            if (i == 2) f.cookie = false;
            if (i == 3) f.top = TOP.replace("create", "orders");
            if (i == 4) f.session.invalidate();
            if (i == 5) f.session.expire(f.job);
            if (i == 6) f.now += PhotoSession.TTL_MS;
            if (i == 7) f.session.command("photo-cancel:" + ID, false);
            f.text();
            f.read();
            check(f.disposals == 1 && f.job.discarded && f.job.result == null, "invalidations clear state");
            check(f.output.stream().noneMatch(s -> s.startsWith("photo-result:")), "no late data");
        }
        f = new Fake();
        f.photo();
        Job old = f.job;
        f.session.invalidate();
        f.photo();
        f.session.cameraReturned(old, null);
        f.session.recognized(old, "old", null);
        f.session.expire(old);
        check(f.recognitions == 0 && !f.job.discarded, "old result and timer cannot affect reuse of id");
        f.camera();
        f.connected = false;
        f.text();
        f.connected = true;
        f.read();
        check(f.recognitions == 1 && f.last().startsWith("photo-result:"), "queued result delivered on rebind");
    }

    private static void boundaries() {
        for (Error error : Error.values()) {
            Fake f = new Fake();
            f.photo();
            f.pause();
            f.session.cameraReturned(f.job, error);
            f.foreground = true;
            f.read();
            check(f.last().equals("photo-error:" + ID + ":" + error.name()) && f.recognitions == 0, "bounded camera error");
        }
        for (String text : new String[] {null, "", "   ", "bad\0value", "\u202einverted", "\u2066prefix",
                new String(new char[16385]).replace('\0', 'A')}) {
            Fake f = new Fake();
            f.photo();
            f.camera();
            f.session.recognized(f.job, text, null);
            check(f.last().equals("photo-error:" + ID + (text == null || text.trim().isEmpty() ? ":EMPTY" : ":INVALID")), "bounded text");
        }
        check(!PhotoSession.validLength(0) && !PhotoSession.validLength(Long.MAX_VALUE), "unsafe sizes");
        check(PhotoSession.validLength(24L << 20) && !PhotoSession.validLength((24L << 20) + 1), "size ceiling");
        check(PhotoSession.targetSize(0, 100) == null && PhotoSession.targetSize(Integer.MAX_VALUE, 200) == null, "dimensions");
        check(PhotoSession.targetSize(12000, 10000) == null, "pixel budget");
        check(Arrays.equals(PhotoSession.targetSize(4096, 3072), new int[] {1920,1440}), "landscape");
        check(Arrays.equals(PhotoSession.targetSize(3072, 4096), new int[] {1440,1920}), "portrait");
        check(Arrays.equals(PhotoSession.targetSize(1024, 600), new int[] {1024,600}), "no upscaling");
    }

    public static void main(String[] ignored) {
        taps();
        commands();
        lifecycle();
        boundaries();
        System.out.println("W45 photo session checks passed: " + checks);
    }
}
