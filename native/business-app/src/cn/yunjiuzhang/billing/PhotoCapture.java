package cn.yunjiuzhang.billing;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import java.io.FileInputStream;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import cn.yunjiuzhang.billing.PhotoSession.Error;
import cn.yunjiuzhang.billing.PhotoSession.Job;

/** Owns a single system-camera round trip. Ignores all returned Intent extras and URIs. */
final class PhotoCapture implements PhotoSession.Host {
    interface Sender { boolean send(String message); }
    private static final int GRANT = Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION;
    // A cancelled inference may take time to exit native code. Do not run a second one beside it.
    private static final ExecutorService WORKER = new ThreadPoolExecutor(0, 1, 10,
            TimeUnit.SECONDS, new SynchronousQueue<Runnable>());
    private static int nextCode = 0x6000;
    private final Activity activity;
    private final MicrophonePolicy.Environment environment;
    private final Sender sender;
    private final Handler ui = new Handler(Looper.getMainLooper());
    final PhotoSession session;
    private PhotoProvider.Output output;
    private FileInputStream image;
    private Job pendingCamera;
    private int requestCode;
    private Runnable timeout;
    private Future<?> inference;

    PhotoCapture(Activity activity, OriginPolicy origin, MicrophonePolicy.Environment environment, Sender sender) {
        this.activity = activity;
        this.environment = environment;
        this.sender = sender;
        session = new PhotoSession(this, origin);
    }

    @Override public long now() { return SystemClock.elapsedRealtime(); }
    @Override public MicrophonePolicy.State state() { return environment.current(); }
    @Override public boolean send(String message) { return sender.send(message); }

    @Override public void launch(Job job) {
        try {
            output = PhotoProvider.reserve(activity);
            if (output == null) { session.cameraReturned(job, Error.BUSY); return; }
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, output.uri);
            intent.setClipData(ClipData.newRawUri("capture", output.uri));
            intent.addFlags(GRANT);
            pendingCamera = job;
            if (nextCode > 0xfffe) nextCode = 0x6000;
            requestCode = nextCode++;
            timeout = () -> session.expire(job);
            ui.postDelayed(timeout, PhotoSession.TTL_MS);
            activity.startActivityForResult(intent, requestCode);
        } catch (IOException | RuntimeException unavailable) {
            releaseOutput(false);
            session.cameraReturned(job, Error.UNAVAILABLE);
        }
    }

    void result(int code, int result) {
        if (pendingCamera == null || code != requestCode) return;
        Job job = pendingCamera;
        boolean ok = result == Activity.RESULT_OK;
        releaseOutput(ok);
        session.cameraReturned(job, !ok ? Error.CANCELLED : image == null ? Error.INVALID : null);
    }

    private void releaseOutput(boolean keepDescriptor) {
        pendingCamera = null;
        PhotoProvider.Output target = output;
        output = null;
        if (target == null) return;
        PhotoProvider.withdraw(target);
        try {
            activity.revokeUriPermission(target.uri, GRANT);
            if (keepDescriptor && PhotoSession.validLength(target.file.length())) image = new FileInputStream(target.file);
        } catch (IOException | RuntimeException invalid) { closeImage(); }
        finally {
            // Unlink now, even if the document never comes back. Only the app's descriptor survives.
            if (!target.file.delete() && target.file.exists()) closeImage();
        }
    }

    @Override public void recognize(Job job) {
        FileInputStream input = image;
        if (input == null) { session.recognized(job, null, Error.INVALID); return; }
        try {
            inference = WORKER.submit(() -> {
                try {
                    String text = PhotoImage.recognize(activity.getAssets(), input, job);
                    finish(job, text, null);
                } catch (PhotoImage.Invalid badImage) { finish(job, null, Error.INVALID); }
                catch (ClassNotFoundException | NoSuchMethodException | LinkageError missing) {
                    finish(job, null, Error.UNAVAILABLE);
                } catch (Exception | OutOfMemoryError failed) { finish(job, null, Error.FAILED); }
            });
        } catch (RejectedExecutionException busy) {
            closeImage();
            session.recognized(job, null, Error.BUSY);
        }
    }

    private void finish(Job job, String text, Error reason) {
        if (job.discarded) return;
        ui.post(() -> {
            if (job.discarded) return;
            inference = null;
            image = null;
            session.recognized(job, text, reason);
        });
    }

    private void closeImage() {
        if (image != null) try { image.close(); } catch (IOException ignored) { }
        image = null;
    }

    @Override public void dispose(Job job) {
        if (timeout != null) ui.removeCallbacks(timeout);
        timeout = null;
        releaseOutput(false);
        if (inference != null) inference.cancel(true);
        inference = null;
        closeImage();
    }
}
