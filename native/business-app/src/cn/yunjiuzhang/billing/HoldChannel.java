package cn.yunjiuzhang.billing;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;
import java.util.concurrent.Executor;
import java.util.concurrent.RejectedExecutionException;
import cn.yunjiuzhang.billing.HoldSession.Error;
import cn.yunjiuzhang.billing.HoldSession.Take;

/** One port delivered to the configured main frame. No script-object binding or URL scheme. */
final class HoldChannel implements HoldSession.Host, HoldRecorder.Platform {
    interface Permission { Error request(); }
    private final Activity activity;
    private final WebView view;
    private final OriginPolicy origin;
    private final MicrophonePolicy.Environment environment;
    private final Permission permission;
    private final Executor worker;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final HoldSession session;
    private final PhotoSession photos;
    private final int slop;
    private float tapX, tapY;
    private WebMessagePort local;
    private final Runnable watchdog = new Runnable() {
        @Override public void run() {
            if (session.check()) ui.postDelayed(this, 150);
            else if (!session.current()) close();
        }
    };

    HoldChannel(Activity activity, WebView view, OriginPolicy origin, MicrophonePolicy.Environment environment,
            MicrophonePolicy.State binding, Permission permission, Executor worker, PhotoSession photos) {
        this.activity = activity;
        this.view = view;
        this.origin = origin;
        this.environment = environment;
        this.permission = permission;
        this.worker = worker;
        this.photos = photos;
        slop = android.view.ViewConfiguration.get(activity).getScaledTouchSlop();
        session = new HoldSession(this, origin, binding);
    }

    void connect() {
        if (!session.current()) return;
        WebMessagePort remote = null;
        try {
            WebMessagePort[] pair = view.createWebMessageChannel();
            local = pair[0];
            remote = pair[1];
            local.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override public void onMessage(WebMessagePort source, WebMessage message) {
                    if (message == null) return;
                    WebMessagePort[] extra = message.getPorts();
                    if (extra != null && extra.length != 0) {
                        for (WebMessagePort port : extra) releasePort(port);
                        return;
                    }
                    // Some WebView providers wrap the callback port in a new Java object.
                    if (local == null) return;
                    String data;
                    try { data = message.getData(); }
                    catch (IllegalStateException notText) { return; }
                    if (photos != null && data != null && data.startsWith("photo")) {
                        if (session.current()) photos.command(data, data.startsWith("photo:") && session.consumeTap());
                    } else session.command(data);
                }
            }, ui);
            view.setOnTouchListener((v, event) -> {
                touch(event);
                return false; // The page still owns its button, pointer capture and slide-to-cancel UX.
            });
            view.postWebMessage(new WebMessage(HoldSession.PORT, new WebMessagePort[] { remote }),
                    Uri.parse(origin.normalizedOrigin()));
        } catch (RuntimeException unavailable) {
            close();
            releasePort(remote);
        }
    }

    private void touch(MotionEvent event) {
        int flags = MotionEvent.FLAG_WINDOW_IS_OBSCURED | MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED;
        if (android.os.Build.VERSION.SDK_INT >= 33) flags |= MotionEvent.FLAG_CANCELED;
        if (!event.isFromSource(InputDevice.SOURCE_TOUCHSCREEN) || event.getPointerCount() != 1
                || event.getToolType(0) != MotionEvent.TOOL_TYPE_FINGER || (event.getFlags() & flags) != 0) {
            session.cancel();
            return;
        }
        if (Math.abs(event.getX() - tapX) > slop || Math.abs(event.getY() - tapY) > slop) session.moved();
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                tapX = event.getX();
                tapY = event.getY();
                if (event.getDownTime() == event.getEventTime()) session.down(event.getDownTime());
                else session.cancel();
                break;
            case MotionEvent.ACTION_UP: session.up(event.getDownTime(), event.getEventTime()); break;
            case MotionEvent.ACTION_MOVE: break;
            default: session.cancel();
        }
    }

    boolean connected() { return local != null && session.current(); }

    private static void releasePort(WebMessagePort port) {
        if (port != null) try { port.close(); } catch (RuntimeException transferred) { /* No longer owned. */ }
    }

    void close() {
        if (photos != null && local != null) photos.disconnect();
        session.close();
        ui.removeCallbacks(watchdog);
        if (local != null) {
            view.setOnTouchListener(null);
            releasePort(local);
            local = null;
        }
    }

    @Override public long now() { return SystemClock.uptimeMillis(); }
    @Override public MicrophonePolicy.State state() { return environment.current(); }
    @Override public boolean permitted() {
        return activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    @Override public void askPermission(String id) {
        Error outcome = permission.request();
        send("error:" + id + ":" + outcome.name());
    }

    @Override public void send(String message) {
        deliver(message);
    }

    boolean deliver(String message) {
        if (!connected()) return false;
        try { local.postMessage(new WebMessage(message)); return true; }
        catch (RuntimeException gone) { close(); return false; }
    }

    @Override public void launch(Take take) {
        ui.removeCallbacks(watchdog);
        ui.postDelayed(watchdog, 150);
        try { worker.execute(() -> new HoldRecorder(this, take).run()); }
        catch (RejectedExecutionException busy) { session.fail(take, Error.BUSY); }
    }

    @Override public void started(Take take) { ui.post(() -> session.started(take)); }
    @Override public void audio(Take take) {
        if (!ui.post(() -> session.audio(take))) take.discard();
    }
    @Override public void failure(Take take, Error error) { ui.post(() -> session.fail(take, error)); }
    @Override public void pause() { SystemClock.sleep(8); }

    @Override public HoldRecorder.Input open(int rate, boolean recognition) {
        int channels = AudioFormat.CHANNEL_IN_MONO, encoding = AudioFormat.ENCODING_PCM_16BIT;
        int min = AudioRecord.getMinBufferSize(rate, channels, encoding);
        if (min <= 0 || min > rate * 2) return null;
        int source = recognition ? MediaRecorder.AudioSource.VOICE_RECOGNITION : MediaRecorder.AudioSource.MIC;
        AudioRecord record = new AudioRecord(source, rate, channels, encoding, Math.max(min * 2, rate / 5));
        try {
            if (record.getState() != AudioRecord.STATE_INITIALIZED || record.getSampleRate() != rate
                    || record.getChannelCount() != 1 || record.getAudioFormat() != encoding) {
                throw new IllegalStateException();
            }
        } catch (RuntimeException invalid) {
            record.release();
            throw invalid;
        }
        return new HoldRecorder.Input() {
            @Override public void start() {
                record.startRecording();
                if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException();
            }
            @Override public int read(short[] samples) {
                return record.read(samples, 0, samples.length, AudioRecord.READ_NON_BLOCKING);
            }
            @Override public void release() {
                try {
                    if (record.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) record.stop();
                } finally { record.release(); }
            }
        };
    }
}
