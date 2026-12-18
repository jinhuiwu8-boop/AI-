package cn.yunjiuzhang.billing;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;

/** UI-thread-only native precondition. A local observation is NEVER server authorization. */
public final class DeviceCredentialPolicy {
    public static final String PURPOSE = "CHANGE_PASSWORD";
    public enum Failure {
        DISABLED, BUSY, BACKGROUND, DESTROYED, INVALID_CHALLENGE, EXPIRED, REPLAY,
        AUTHORIZATION_CHANGED, UI_CHANGED, UNSUPPORTED, PERMISSION_MISSING, NO_CREDENTIAL,
        SYSTEM_UNAVAILABLE, SYSTEM_ERROR, CANCELLED, WRONG_AUTHENTICATOR, LOCAL_LIMIT
    }
    public enum Outcome { DEVICE_CREDENTIAL, OTHER_AUTHENTICATOR }
    public interface Clock { long nowMillis(); }
    public interface Environment { State current(); }
    public interface Cancellation { void cancel(); }
    public interface Callback { void completed(Outcome outcome); void failed(Failure failure); }
    public interface Prompt {
        Failure unavailable(); // null means available, never means authenticated.
        Cancellation start(Challenge challenge, Callback callback);
    }
    public interface Listener {
        void observationReady(); // Native caller must take/recheck it, not forward a boolean to a webpage.
        void failed(Failure failure);
    }
    public static final class State {
        public final boolean enabled, authorized, foreground;
        public final String ownerSubject, deviceKeySha256;
        public final long authorizationGeneration, nativeGeneration, uiGeneration;
        public State(boolean enabled, boolean authorized, boolean foreground, String ownerSubject,
                String deviceKeySha256, long authorizationGeneration, long nativeGeneration, long uiGeneration) {
            this.enabled = enabled; this.authorized = authorized; this.foreground = foreground;
            this.ownerSubject = ownerSubject; this.deviceKeySha256 = deviceKeySha256;
            this.authorizationGeneration = authorizationGeneration; this.nativeGeneration = nativeGeneration;
            this.uiGeneration = uiGeneration;
        }
    }
    /** Future trusted-native server response only. Never construct from Intent or JS bridge fields. */
    public static final class Challenge {
        public final String id, nonce, purpose, serviceOrigin, ownerSubject, deviceKeySha256;
        public final long authorizationGeneration, expiresAtMillis;
        public Challenge(String id, String nonce, String purpose, String serviceOrigin, String ownerSubject,
                String deviceKeySha256, long authorizationGeneration, long expiresAtMillis) {
            this.id = id; this.nonce = nonce; this.purpose = purpose; this.serviceOrigin = serviceOrigin;
            this.ownerSubject = ownerSubject; this.deviceKeySha256 = deviceKeySha256;
            this.authorizationGeneration = authorizationGeneration; this.expiresAtMillis = expiresAtMillis;
        }
    }
    public static final class Observation {
        public final Challenge challenge;
        public final long observedAtMillis;
        public final String source = "ANDROID_DEVICE_CREDENTIAL_CALLBACK";
        public final boolean serverVerified = false;
        public final boolean passwordChangeAuthorized = false;
        private final State state;
        private Observation(Challenge challenge, State state, long observedAtMillis) {
            this.challenge = challenge; this.state = state; this.observedAtMillis = observedAtMillis;
        }
    }
    private static final class Pending {
        final Challenge challenge;
        final State state;
        final Listener listener;
        Cancellation cancellation;
        Pending(Challenge challenge, State state, Listener listener) {
            this.challenge = challenge; this.state = state; this.listener = listener;
        }
    }
    private final OriginPolicy origin;
    private final Environment environment;
    private final Clock clock;
    private final Prompt prompt;
    private final long maximumLifetimeMillis;
    private final Map<String, Long> used = new LinkedHashMap<>();
    private Pending pending;
    private Observation observation;
    private boolean started, destroyed;

    public DeviceCredentialPolicy(OriginPolicy origin, Environment environment, Clock clock, Prompt prompt) {
        this(origin, environment, clock, prompt, 300000L);
    }
    public DeviceCredentialPolicy(OriginPolicy origin, Environment environment, Clock clock, Prompt prompt, long maximumLifetimeMillis) {
        if (origin == null || environment == null || clock == null || prompt == null || maximumLifetimeMillis < 1
                || maximumLifetimeMillis > 3600000L) throw new IllegalArgumentException("Invalid native credential policy");
        this.origin = origin; this.environment = environment; this.clock = clock; this.prompt = prompt;
        this.maximumLifetimeMillis = maximumLifetimeMillis;
    }

    private static boolean shape(String text, String pattern) { return text != null && text.matches(pattern); }
    private Failure valid(Challenge challenge, State state, long now) {
        if (destroyed) return Failure.DESTROYED;
        if (!origin.isConfigured() || state == null || !state.enabled) return Failure.DISABLED;
        if (!started || !state.foreground) return Failure.BACKGROUND;
        if (!state.authorized) return Failure.AUTHORIZATION_CHANGED;
        if (challenge == null || !shape(challenge.id, "[0-9a-f]{32}") || !shape(challenge.nonce, "[0-9a-f]{64}")
                || !PURPOSE.equals(challenge.purpose) || !origin.normalizedOrigin().equals(challenge.serviceOrigin)
                || !shape(challenge.ownerSubject, "[A-Za-z0-9._:-]{1,128}")
                || !shape(challenge.deviceKeySha256, "[0-9a-f]{64}") || challenge.authorizationGeneration < 0
                || state.nativeGeneration < 0 || state.uiGeneration < 0 || now < 0) return Failure.INVALID_CHALLENGE;
        if (!challenge.ownerSubject.equals(state.ownerSubject) || !challenge.deviceKeySha256.equals(state.deviceKeySha256)
                || challenge.authorizationGeneration != state.authorizationGeneration) return Failure.AUTHORIZATION_CHANGED;
        if (challenge.expiresAtMillis <= now) return Failure.EXPIRED;
        if (now > Long.MAX_VALUE - maximumLifetimeMillis || challenge.expiresAtMillis - now > maximumLifetimeMillis) return Failure.INVALID_CHALLENGE;
        return null;
    }
    private Failure current(Pending operation) {
        State state = environment.current();
        Failure failure = valid(operation.challenge, state, clock.nowMillis());
        if (failure != null) return failure;
        if (state.nativeGeneration != operation.state.nativeGeneration) return Failure.AUTHORIZATION_CHANGED;
        if (state.uiGeneration != operation.state.uiGeneration) return Failure.UI_CHANGED;
        return null;
    }

    /** True means an attempt was accepted, never means a password change is authorized. */
    public boolean begin(Challenge challenge, Listener listener) {
        if (listener == null) throw new IllegalArgumentException("Native listener required");
        if (destroyed) { failed(listener, Failure.DESTROYED); return false; }
        if (pending != null) { failed(listener, Failure.BUSY); return false; }
        observation = null; // A failed new request must not accidentally consume an earlier challenge's observation.
        State state;
        long now;
        Failure failure;
        try { state = environment.current(); now = clock.nowMillis(); failure = valid(challenge, state, now); }
        catch (RuntimeException unavailable) { failed(listener, Failure.SYSTEM_UNAVAILABLE); return false; }
        if (failure != null) { failed(listener, failure); return false; }
        Iterator<Map.Entry<String, Long>> entries = used.entrySet().iterator();
        while (entries.hasNext()) if (entries.next().getValue() <= now) entries.remove();
        if (used.containsKey(challenge.id)) { failed(listener, Failure.REPLAY); return false; }
        if (used.size() >= 128) { failed(listener, Failure.LOCAL_LIMIT); return false; }
        try { failure = prompt.unavailable(); } catch (RuntimeException unavailable) { failure = Failure.SYSTEM_UNAVAILABLE; }
        if (failure != null) { failed(listener, failure); return false; }
        Pending operation = new Pending(challenge, state, listener);
        try { failure = current(operation); } catch (RuntimeException unavailable) { failure = Failure.SYSTEM_UNAVAILABLE; }
        if (failure != null) { failed(listener, failure); return false; }
        // Every launched attempt consumes its local challenge ID, including cancellation/failure.
        used.put(challenge.id, challenge.expiresAtMillis);
        observation = null;
        pending = operation;
        try {
            Cancellation cancellation = prompt.start(challenge, new Callback() {
                public void completed(Outcome outcome) {
                    if (pending != operation) return;
                    if (outcome != Outcome.DEVICE_CREDENTIAL) { reject(operation, Failure.WRONG_AUTHENTICATOR); return; }
                    Failure changed;
                    try { changed = current(operation); } catch (RuntimeException unavailable) { changed = Failure.SYSTEM_UNAVAILABLE; }
                    if (changed != null) { reject(operation, changed); return; }
                    long observedAt;
                    try { observedAt = clock.nowMillis(); } catch (RuntimeException unavailable) { reject(operation, Failure.SYSTEM_UNAVAILABLE); return; }
                    if (observedAt < 0 || observedAt >= challenge.expiresAtMillis) { reject(operation, Failure.EXPIRED); return; }
                    pending = null;
                    observation = new Observation(challenge, operation.state, observedAt);
                    release(operation.cancellation);
                    try { listener.observationReady(); } catch (RuntimeException unavailable) {
                        if (observation != null && observation.challenge == challenge) observation = null;
                    }
                }
                public void failed(Failure error) {
                    if (pending == operation) reject(operation, error == null ? Failure.SYSTEM_ERROR : error);
                }
            });
            if (pending == operation) {
                operation.cancellation = cancellation;
                if (cancellation == null) reject(operation, Failure.SYSTEM_UNAVAILABLE);
            } else release(cancellation); // Handles callbacks which synchronously completed/cancelled during start.
        } catch (RuntimeException unavailable) {
            if (pending == operation) reject(operation, Failure.SYSTEM_ERROR);
            else if (observation != null && observation.challenge == challenge) observation = null;
        }
        return true;
    }

    /** Single native consumption; no serializable true/Intent/WebView credential. */
    public Observation takeObservation() {
        Observation value = observation;
        observation = null;
        if (value == null) return null;
        Pending check = new Pending(value.challenge, value.state, null);
        try { return current(check) == null ? value : null; } catch (RuntimeException unavailable) { return null; }
    }
    public void onStart() { if (!destroyed) started = true; }
    public void onStop() { started = false; invalidate(Failure.BACKGROUND); }
    public void authorizationChanged() { invalidate(Failure.AUTHORIZATION_CHANGED); }
    public void pageInvalidated() { invalidate(Failure.UI_CHANGED); }
    public void cancel() { invalidate(Failure.CANCELLED); }
    public void checkExpiry() {
        if (pending == null) return;
        Failure failure;
        try { failure = current(pending); } catch (RuntimeException unavailable) { failure = Failure.SYSTEM_UNAVAILABLE; }
        if (failure != null) reject(pending, failure);
    }
    public void close() { destroyed = true; started = false; invalidate(Failure.DESTROYED); used.clear(); }
    private void invalidate(Failure failure) {
        observation = null;
        if (pending != null) reject(pending, failure);
    }
    private void reject(Pending operation, Failure failure) {
        if (pending != operation) return;
        pending = null; observation = null;
        release(operation.cancellation); // Clear owner before cancel: a reentrant/late system callback cannot steal the next attempt.
        failed(operation.listener, failure);
    }
    private static void release(Cancellation cancellation) {
        if (cancellation != null) try { cancellation.cancel(); } catch (RuntimeException unavailable) { /* Already released. */ }
    }
    private static void failed(Listener listener, Failure failure) {
        try { listener.failed(failure); } catch (RuntimeException unavailable) { /* No result may escape as authorization. */ }
    }
}
