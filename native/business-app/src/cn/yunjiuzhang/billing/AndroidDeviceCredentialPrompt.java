package cn.yunjiuzhang.billing;

import android.Manifest;
import android.app.Activity;
import android.app.KeyguardManager;
import android.content.pm.PackageManager;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;

/** Reusable but deliberately unmounted until ROOT defines the trusted server challenge/proof contract. */
public final class AndroidDeviceCredentialPrompt {
    private final Activity activity;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final DeviceCredentialPolicy policy;

    public AndroidDeviceCredentialPrompt(Activity activity, OriginPolicy origin, DeviceCredentialPolicy.Environment environment) {
        if (activity == null) throw new IllegalArgumentException("Native Activity required");
        this.activity = activity;
        this.policy = new DeviceCredentialPolicy(origin, environment, System::currentTimeMillis, new DeviceCredentialPolicy.Prompt() {
            @Override public DeviceCredentialPolicy.Failure unavailable() {
                if (Build.VERSION.SDK_INT < 30) return DeviceCredentialPolicy.Failure.UNSUPPORTED;
                if (activity.isFinishing() || activity.isDestroyed()) return DeviceCredentialPolicy.Failure.DESTROYED;
                // Normal manifest permission, never request a runtime permission or change system settings here.
                if (activity.checkSelfPermission(Manifest.permission.USE_BIOMETRIC) != PackageManager.PERMISSION_GRANTED) {
                    return DeviceCredentialPolicy.Failure.PERMISSION_MISSING;
                }
                KeyguardManager keyguard = activity.getSystemService(KeyguardManager.class);
                if (keyguard == null || !keyguard.isDeviceSecure()) return DeviceCredentialPolicy.Failure.NO_CREDENTIAL;
                BiometricManager manager = activity.getSystemService(BiometricManager.class);
                if (manager == null || manager.canAuthenticate(BiometricManager.Authenticators.DEVICE_CREDENTIAL) != BiometricManager.BIOMETRIC_SUCCESS) {
                    return DeviceCredentialPolicy.Failure.SYSTEM_UNAVAILABLE;
                }
                return null;
            }
            @Override public DeviceCredentialPolicy.Cancellation start(DeviceCredentialPolicy.Challenge challenge, DeviceCredentialPolicy.Callback callback) {
                if (Build.VERSION.SDK_INT < 30) throw new IllegalStateException("Device credential prompt unavailable");
                CancellationSignal signal = new CancellationSignal();
                Runnable expiry = () -> policy.checkExpiry();
                BiometricPrompt prompt = new BiometricPrompt.Builder(activity)
                        .setTitle("核验手机系统凭据")
                        .setDescription("请在Android系统界面完成锁屏凭据核验。应用不读取密码；核验结果仍需服务端验证。")
                        .setAllowedAuthenticators(BiometricManager.Authenticators.DEVICE_CREDENTIAL).build();
                main.postDelayed(expiry, Math.max(0L, challenge.expiresAtMillis - System.currentTimeMillis()));
                try {
                    prompt.authenticate(signal, activity.getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                        @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                            main.removeCallbacks(expiry);
                            callback.completed(result != null && result.getAuthenticationType() == BiometricPrompt.AUTHENTICATION_RESULT_TYPE_DEVICE_CREDENTIAL
                                    ? DeviceCredentialPolicy.Outcome.DEVICE_CREDENTIAL : DeviceCredentialPolicy.Outcome.OTHER_AUTHENTICATOR);
                        }
                        @Override public void onAuthenticationError(int code, CharSequence ignoredSystemDetail) {
                            main.removeCallbacks(expiry);
                            callback.failed(code == BiometricPrompt.BIOMETRIC_ERROR_CANCELED || code == BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED
                                    ? DeviceCredentialPolicy.Failure.CANCELLED : DeviceCredentialPolicy.Failure.SYSTEM_ERROR);
                        }
                        @Override public void onAuthenticationFailed() {
                            main.removeCallbacks(expiry);
                            callback.failed(DeviceCredentialPolicy.Failure.SYSTEM_ERROR);
                        }
                    });
                } catch (RuntimeException unavailable) {
                    main.removeCallbacks(expiry); signal.cancel(); throw unavailable;
                }
                return () -> { main.removeCallbacks(expiry); signal.cancel(); };
            }
        });
    }
    private void uiThread() {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("Native credential flow requires UI thread");
    }
    public boolean beginTrustedChallenge(DeviceCredentialPolicy.Challenge challenge, DeviceCredentialPolicy.Listener listener) {
        uiThread(); return policy.begin(challenge, listener);
    }
    public DeviceCredentialPolicy.Observation takeObservation() { uiThread(); return policy.takeObservation(); }
    public void onStart() { uiThread(); policy.onStart(); }
    // Do not infer a result from onPause, Intent data, RESULT_OK or Activity lifecycle alone.
    public void onStop() { uiThread(); policy.onStop(); }
    public void onAuthorizationChanged() { uiThread(); policy.authorizationChanged(); }
    public void onPageInvalidated() { uiThread(); policy.pageInvalidated(); }
    public void cancel() { uiThread(); policy.cancel(); }
    public void onDestroy() { uiThread(); policy.close(); }
}
