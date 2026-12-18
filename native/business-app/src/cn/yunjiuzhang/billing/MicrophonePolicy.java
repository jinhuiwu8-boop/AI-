package cn.yunjiuzhang.billing;

/** UI-thread-only permission broker. No Android dependency, media data or network access. */
public final class MicrophonePolicy {
    public static final String UA_TOKEN = "YJZMic/1";
    public static final String AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE";
    public static final String RECORD_AUDIO = "android.permission.RECORD_AUDIO";

    public interface Request {
        Object identity();
        String origin();
        String[] resources();
        void grantAudio();
        void deny();
    }
    public interface Environment { State current(); }
    public interface Platform {
        boolean hasAudioPermission();
        void requestAudioPermission();
    }
    public static final class State {
        public final boolean enabled, authorized, foreground, loaded;
        public final String topUrl;
        public final long authorization, page;
        public State(boolean enabled, boolean authorized, boolean foreground, boolean loaded,
                String topUrl, long authorization, long page) {
            this.enabled = enabled; this.authorized = authorized; this.foreground = foreground;
            this.loaded = loaded; this.topUrl = topUrl; this.authorization = authorization; this.page = page;
        }
    }
    private static final class Pending {
        final Request request;
        final State state;
        Pending(Request request, State state) { this.request = request; this.state = state; }
    }
    private final OriginPolicy origin;
    private final Environment environment;
    private final Platform platform;
    private final java.util.Set<Object> cancelledRequests = java.util.Collections.newSetFromMap(new java.util.WeakHashMap<Object, Boolean>());
    private Pending pending;
    private boolean awaitingSystemResult;
    private boolean activeCapture;
    private boolean lifecycleHidden;
    private boolean closed;

    public MicrophonePolicy(OriginPolicy origin, Environment environment, Platform platform) {
        this.origin = origin; this.environment = environment; this.platform = platform;
    }

    public static boolean eligible(OriginPolicy origin, State state, String requestingOrigin, String[] resources) {
        if (!controlledCreatePage(origin, state) || !state.foreground || resources == null || resources.length != 1
                || !AUDIO_CAPTURE.equals(resources[0])) return false;
        String trusted = origin.normalizedOrigin();
        return trusted.equals(requestingOrigin) || (trusted + "/").equals(requestingOrigin);
    }

    private static boolean controlledCreatePage(OriginPolicy origin, State state) {
        return origin != null && origin.isConfigured() && state != null && state.enabled && state.authorized
                && state.loaded && (origin.normalizedOrigin() + "/mobile#create").equals(state.topUrl);
    }

    /** Cleanup only; unlike granting, it must still work after authorization became invalid. */
    public static boolean cleanupPage(OriginPolicy origin, boolean enabled, String topUrl) {
        if (!enabled || origin == null || !origin.allowsNavigation(topUrl)) return false;
        try {
            java.net.URI page = new java.net.URI(topUrl);
            return "/mobile".equals(page.getRawPath()) && page.getRawQuery() == null;
        } catch (Exception invalid) { return false; }
    }

    public static boolean audioGrantedResult(String[] permissions, int[] grants) {
        // PackageManager.PERMISSION_GRANTED is 0. Empty/cancelled/mixed callbacks fail closed.
        return permissions != null && permissions.length == 1 && RECORD_AUDIO.equals(permissions[0])
                && grants != null && grants.length == 1 && grants[0] == 0;
    }

    /** Only restore the unresolved system-dialog barrier, never a page or authorization. */
    public void restoreAwaitingSystemResult(boolean waiting) {
        if (waiting) awaitingSystemResult = true;
    }
    public boolean awaitingSystemResult() { return awaitingSystemResult; }

    public void request(Request request) {
        if (request == null) return;
        try {
            if (cancelledRequests.contains(request.identity())) { deny(request); return; }
        } catch (RuntimeException invalid) { deny(request); return; }
        if (pending != null && sameIdentity(pending.request, request)) return; // Duplicate delivery, not a second operation.
        if (closed || awaitingSystemResult || pending != null) { deny(request); return; }
        try {
            State state = environment.current();
            if (!eligible(origin, state, request.origin(), request.resources()) || request.identity() == null) {
                deny(request); return;
            }
            pending = new Pending(request, state);
            if (platform.hasAudioPermission()) {
                resolve(true);
            } else {
                // Set before invoking Android: even reentrant cancellation cannot free this slot.
                awaitingSystemResult = true;
                try { platform.requestAudioPermission(); }
                catch (RuntimeException unavailable) {
                    invalidate();
                    // Invocation outcome is unknown. Preserve barrier until Android returns or Activity is replaced.
                }
            }
        } catch (RuntimeException invalid) {
            if (pending != null) invalidate();
            else deny(request);
        }
    }

    /** Called only for the dedicated Android request code; malformed/empty results are denial. */
    public void systemResult(boolean granted) {
        if (!awaitingSystemResult) return;
        awaitingSystemResult = false;
        resolve(granted);
    }

    private void resolve(boolean granted) {
        Pending operation = pending;
        pending = null;
        if (operation == null) return;
        try {
            boolean systemAllows = !closed && granted && platform.hasAudioPermission();
            State state = environment.current();
            if (systemAllows && state != null
                    && state.authorization == operation.state.authorization && state.page == operation.state.page
                    && eligible(origin, state, operation.request.origin(), operation.request.resources())) {
                activeCapture = true;
                operation.request.grantAudio();
                return;
            }
        } catch (RuntimeException unavailable) { activeCapture = false; /* Never grant another request. */ }
        deny(operation.request);
    }

    public void cancelled(Object identity) {
        if (identity == null) return;
        // A cancellation can reach the UI queue before the corresponding request runnable.
        cancelledRequests.add(identity);
        if (pending == null || pending.request.identity() != identity) return;
        // WebView already cancelled this request. Do not grant or double-complete it.
        pending = null;
        // awaitingSystemResult deliberately remains true until the original Android callback.
    }

    /** Return whether the owning WebView should receive its fixed pagehide cleanup signal. */
    public boolean invalidate() {
        Pending operation = pending;
        pending = null;
        boolean cleanup = activeCapture || operation != null;
        activeCapture = false;
        if (operation != null) deny(operation.request);
        return cleanup;
    }

    /** Stop even when Chromium reused a prior audio grant without another permission callback. */
    public boolean stopped() {
        boolean cleanup = invalidate();
        try { cleanup = cleanup || (!closed && controlledCreatePage(origin, environment.current())); }
        catch (RuntimeException unavailable) { /* Prior active/pending capture still gets cleaned. */ }
        lifecycleHidden = lifecycleHidden || cleanup;
        return cleanup;
    }

    /** Reused WebViews need a paired refresh after the native fixed pagehide cleanup event. */
    public boolean started() {
        boolean hidden = lifecycleHidden;
        lifecycleHidden = false;
        if (!hidden || closed) return false;
        try {
            State state = environment.current();
            return controlledCreatePage(origin, state) && state.foreground;
        } catch (RuntimeException unavailable) { return false; }
    }

    public boolean close() {
        closed = true;
        return invalidate();
    }
    private static boolean sameIdentity(Request one, Request two) {
        try { return one.identity() != null && one.identity() == two.identity(); }
        catch (RuntimeException unavailable) { return false; }
    }
    private static void deny(Request request) {
        try { request.deny(); } catch (RuntimeException alreadyCancelled) { /* Already released by WebView. */ }
    }
}
