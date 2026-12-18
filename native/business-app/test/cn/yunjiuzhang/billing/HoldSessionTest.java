package cn.yunjiuzhang.billing;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Base64;
import java.util.ArrayList;
import java.util.List;
import cn.yunjiuzhang.billing.HoldSession.Error;
import cn.yunjiuzhang.billing.HoldSession.Take;

/** No Android, device, network, recordings or external fixtures. */
public final class HoldSessionTest {
    private static final String A = "0123456789abcdef0123456789abcdef";
    private static final String B = "ffffffffffffffffffffffffffffffff";
    private static final String TOP = "https://trial.invalid/mobile#create";
    private static final OriginPolicy ORIGIN = OriginPolicy.fromBuildOrigin("https://trial.invalid");
    private static int checks;

    private static void check(boolean ok, String description) {
        if (!ok) throw new AssertionError(description);
        checks++;
    }

    private static final class Fixture implements HoldSession.Host, HoldRecorder.Platform {
        long now = 2000, auth = 1, page = 1;
        boolean allowed = true, loaded = true, visible = true, enabled = true, authorized = true;
        String url = TOP;
        List<String> messages = new ArrayList<>();
        int prompted, launched, opens, releases, starts, reads, fallback, delay;
        boolean denied, failedMidway, noStop, cancel, silence, lateCallback, stalled;
        int releaseAfter = 25;
        int rate;
        boolean recognition;
        short[] lastRead;
        Take take;
        HoldSession session = new HoldSession(this, ORIGIN, state());
        public MicrophonePolicy.State state() {
            return new MicrophonePolicy.State(enabled, authorized, visible, loaded, url, auth, page);
        }
        public long now() { return now; }
        public boolean permitted() { return allowed; }
        public void askPermission(String id) { prompted++; }
        public void launch(Take value) { launched++; take = value; }
        public void send(String message) { messages.add(message); }
        public void started(Take take) { session.started(take); }
        public void audio(Take take) { if (!lateCallback) session.audio(take); }
        public void failure(Take take, Error error) { session.fail(take, error); }
        public void pause() { now += 10; }
        void begin() { session.down(now); session.command("start:" + A); }
        void release() {
            session.up(take.down, now);
            if (!noStop) session.command((cancel ? "cancel:" : "stop:") + A);
        }
        String last() { return messages.get(messages.size() - 1); }
        void run() { begin(); new HoldRecorder(this, take).run(); }
        public HoldRecorder.Input open(int hz, boolean mode) {
            opens++;
            if (denied) throw new SecurityException();
            now += delay;
            rate = hz;
            recognition = mode;
            return new HoldRecorder.Input() {
                public void start() {
                    starts++;
                    if (opens <= fallback) throw new IllegalStateException();
                }
                public int read(short[] data) {
                    lastRead = data;
                    if (stalled) return 0;
                    if (reads++ == releaseAfter) { Fixture.this.release(); return 0; }
                    if (failedMidway && reads > 2) return -6;
                    now += 20;
                    session.check();
                    for (int i = 0; i < hz / 50; i++) data[i] = silence ? 0 : (short) (i % 40 < 20 ? 1200 : -1200);
                    return hz / 50;
                }
                public void release() { releases++; }
            };
        }
    }

    private static void gates() {
        for (String url : new String[] { null, "https://trial.invalid/mobile", TOP + "?q", TOP + "/",
                "https://trial.invalid/mobile?x#create", TOP.replace("create", "home"),
                TOP.replace("https:", "http:"), TOP.replace("trial.", "other."), TOP.replace("invalid", "invalid:444"),
                TOP.replace("/mobile", "/%6dobile"), TOP.replace("trial.", "x@trial.") }) {
            Fixture f = new Fixture();
            f.url = url;
            f.begin();
            check(f.launched == 0 && f.prompted == 0, "reject non-exact page " + url);
        }
        for (int i = 0; i < 6; i++) {
            Fixture f = new Fixture();
            if (i == 0) f.enabled = false;
            if (i == 1) f.loaded = false;
            if (i == 2) f.authorized = false;
            if (i == 3) f.visible = false;
            if (i == 4) f.page++;
            if (i == 5) f.auth++;
            f.begin();
            check(f.launched == 0 && f.prompted == 0, "capability bound to page and claim");
        }
        Fixture f = new Fixture();
        f.session.command("start:" + A);
        check(f.launched == 0, "no down");
        f.session.down(f.now);
        for (String command : new String[] { null, "", "START:" + A, "start:" + A.toUpperCase(), "start:" + A + "\n",
                "start:" + A + "0", "start:" + A.substring(1), "start:" + A.substring(1) + "g",
                "file:///x", "stop:", "cancel", "start:" + A + ":x" }) {
            f.session.command(command);
            check(f.launched == 0, "invalid command");
        }
        f.now += 751;
        f.session.command("start:" + A);
        check(f.launched == 0, "stale down");
        f.session.down(f.now + 10);
        f.session.command("start:" + A);
        check(f.launched == 0, "future down");
        f.session.down(f.now);
        f.session.up(f.now, f.now);
        f.session.command("start:" + A);
        check(f.launched == 0, "already released");
        f.allowed = false;
        f.begin();
        check(f.prompted == 1 && f.launched == 0, "permission request only");
        f.allowed = true;
        f.session.command("start:" + A);
        check(f.launched == 0, "permission does not re-arm gesture");
        f.begin();
        f.session.command("start:" + A);
        f.session.command("start:" + B);
        check(f.launched == 1 && f.last().endsWith(":BUSY"), "one invocation");
        f.session.command("stop:" + B);
        f.session.command("cancel:" + B);
        check(f.take.phase == Take.HELD, "foreign id ignored");
        f.session.command("stop:" + A);
        check(f.take.phase == Take.CANCELLED, "JS stop before native up cannot send");
        f.session.command("start:" + A);
        check(f.launched == 1, "no reusing consumed touch");
    }
    private static void lifecycle() {
        for (int i = 0; i < 8; i++) {
            Fixture f = new Fixture();
            f.begin();
            f.release();
            byte[] encoded = { 1, 2, 3 };
            check(f.take.queue(encoded), "committed take queues");
            if (i == 0) f.auth++;
            if (i == 1) f.page++;
            if (i == 2) f.visible = false;
            if (i == 3) f.loaded = false;
            if (i == 4) f.authorized = false;
            if (i == 5) f.session.close();
            if (i == 6) f.allowed = false;
            if (i == 7) f.url = TOP + "Other";
            f.session.audio(f.take);
            f.session.started(f.take);
            check(f.messages.isEmpty() || f.last().endsWith(":DENIED"), "no late result");
            check(Arrays.equals(encoded, new byte[3]), "cancel wipes queued data");
        }
        Fixture f = new Fixture();
        f.begin();
        f.session.up(f.take.down + 1, f.now);
        check(f.take.phase == Take.CANCELLED, "wrong pointer sequence");
        f.begin();
        f.session.up(f.take.down, f.now);
        f.now += 999;
        f.session.command("stop:" + A);
        check(f.take.phase == Take.COMMITTED, "stop inside grace");
        Take old = f.take;
        f.begin();
        f.session.started(old);
        f.session.fail(old, Error.UNAVAILABLE);
        byte[] stale = { 1 };
        check(!old.queue(stale) && stale[0] == 0, "stale bytes wiped");
        check(f.take != old && f.take.phase == Take.HELD, "same ID cannot attach old callback");
        f.session.up(f.take.down, f.now);
        f.now += 1000;
        f.session.command("stop:" + A);
        check(f.take.phase == Take.CANCELLED, "late stop dropped");
        f.begin();
        f.now += 60000;
        check(!f.session.check() && f.last().endsWith(":LIMIT"), "duration watchdog");
        f.begin();
        f.allowed = false;
        check(!f.session.check() && f.last().endsWith(":DENIED"), "permission revoked");
        f.allowed = true;
        f.begin();
        f.session.command("cancel:" + A);
        check(f.take.phase == Take.CANCELLED && f.last().endsWith(":CANCELLED"), "cancel while held");
    }

    private static void verifyWav(byte[] data, int count) {
        ByteBuffer wav = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN);
        check(data.length == 44 + 2 * count && wav.getInt(4) == data.length - 8, "RIFF length");
        check("RIFF".equals(new String(data, 0, 4)) && "WAVEfmt ".equals(new String(data, 8, 8))
                && "data".equals(new String(data, 36, 4)), "standard chunks");
        check(wav.getInt(16) == 16 && wav.getShort(20) == 1 && wav.getShort(22) == 1, "mono PCM");
        check(wav.getInt(24) == 16000 && wav.getInt(28) == 32000 && wav.getShort(32) == 2
                && wav.getShort(34) == 16 && wav.getInt(40) == 2 * count, "accurate PCM16 header");
        check(wav.getShort(44) == 1200, "little endian signal");
    }

    private static void capture() {
        for (int fallback = 0; fallback < 6; fallback++) {
            Fixture f = new Fixture();
            f.fallback = fallback;
            f.run();
            check(f.opens == fallback + 1 && f.releases == f.opens, "release every audio source");
            check(f.recognition == (fallback % 2 == 1) && f.rate == new int[] {16000, 48000, 44100}[fallback / 2], "source selection");
            check(f.messages.size() == 2 && f.messages.get(0).equals("started:" + A) && f.last().startsWith("audio:" + A + ":"), "ordered responses");
            verifyWav(Base64.getDecoder().decode(f.last().substring(39)), 8000);
            check(Arrays.equals(f.lastRead, new short[2048]), "read buffer cleared");
            f.session.audio(f.take);
            check(f.messages.size() == 2, "single audio delivery");
        }
        String[] expected = { "DENIED", "UNAVAILABLE", "UNAVAILABLE", "SHORT", "SILENT", "CANCELLED", "CANCELLED", "RETRY", "UNAVAILABLE" };
        for (int i = 0; i < expected.length; i++) {
            Fixture f = new Fixture();
            if (i == 0) f.denied = true;
            if (i == 1) f.fallback = 6;
            if (i == 2) f.failedMidway = true;
            if (i == 3) f.releaseAfter = 17;
            if (i == 4) f.silence = true;
            if (i == 5) f.noStop = true;
            if (i == 6) f.cancel = true;
            if (i == 7) f.delay = 800;
            if (i == 8) f.stalled = true;
            f.run();
            check(f.last().equals("error:" + A + ":" + expected[i]), "failure " + i + " got " + f.last());
            check(f.messages.stream().noneMatch(s -> s.startsWith("audio:")), "no failure audio");
            if (!f.denied) check(f.releases == f.opens, "failure releases mic");
            if (f.delay > 0) check(f.starts == 0, "no stale hardware start");
            if (f.failedMidway) check(f.opens == 1, "never splice takes");
        }
        Fixture f = new Fixture();
        f.lateCallback = true;
        f.run();
        f.session.command("cancel:" + A);
        f.session.audio(f.take);
        check(f.last().endsWith(":CANCELLED"), "cancel wins over queued audio");
    }

    private static void pcmLimits() {
        short[] input = new short[16000];
        Arrays.fill(input, (short) 2100);
        HoldRecorder.Wave dc = new HoldRecorder.Wave();
        dc.append(input, 16000, 16000);
        check(dc.rejection() == Error.SILENT, "constant offset is not speech");
        input[0] = Short.MIN_VALUE;
        dc.append(input, 16000, 16000);
        check(dc.rejection() == Error.SILENT, "single click");
        HoldRecorder.Wave wave = new HoldRecorder.Wave();
        for (int i = 0; i < input.length; i++) input[i] = (short) (i % 20 < 10 ? 1200 : -1200);
        wave.append(input, 5599, 16000);
        check(wave.rejection() == Error.SHORT, "under 350ms");
        wave.append(input, 1, 16000);
        check(wave.rejection() == null, "350ms audio");
        wave.append(input, 10400, 16000);
        for (int s = 1; s < 60; s++) {
            if (!wave.append(input, 16000, 16000)) throw new AssertionError("unexpected truncation");
        }
        check(!wave.append(input, 1, 16000), "size limit");
        verifyWav(Base64.getDecoder().decode(wave.encode()), 960000);
    }

    public static void main(String[] args) {
        gates();
        lifecycle();
        capture();
        pcmLimits();
        System.out.println("W45 native hold checks passed: " + checks);
    }
}
