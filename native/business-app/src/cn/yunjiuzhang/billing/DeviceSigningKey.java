package cn.yunjiuzhang.billing;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;

/** Per-installation/origin signing identity. Called on the native worker only. */
final class DeviceSigningKey {
    private final OriginPolicy origin;
    DeviceSigningKey(OriginPolicy origin) { this.origin = origin; }

    private KeyStore.PrivateKeyEntry entry() throws Exception {
        synchronized (DeviceSigningKey.class) {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(origin.normalizedOrigin().getBytes(StandardCharsets.UTF_8));
        StringBuilder alias = new StringBuilder("billing.w33.ecp256.");
        for (byte value : digest) alias.append(String.format(java.util.Locale.ROOT, "%02x", value & 255));
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(alias.toString())) {
            KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(alias.toString(), KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY)
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).setUserAuthenticationRequired(false).build());
            generator.generateKeyPair();
        }
        KeyStore.Entry result = store.getEntry(alias.toString(), null);
        if (!(result instanceof KeyStore.PrivateKeyEntry)) throw new IllegalStateException("Device key unavailable.");
        KeyStore.PrivateKeyEntry entry = (KeyStore.PrivateKeyEntry) result;
        PrivateKey key = entry.getPrivateKey();
        if (!"EC".equals(key.getAlgorithm()) || key.getEncoded() != null
                || !(entry.getCertificate().getPublicKey() instanceof ECPublicKey)
                || ((ECPublicKey) entry.getCertificate().getPublicKey()).getParams().getCurve().getField().getFieldSize() != 256) {
            throw new IllegalStateException("Device signing key does not satisfy the required properties.");
        }
        return entry;
        }
    }

    String publicKey() throws Exception {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(entry().getCertificate().getPublicKey().getEncoded());
    }

    String sign(String requestId) throws Exception {
        Signature signature = Signature.getInstance("SHA256withECDSA");
        signature.initSign(entry().getPrivateKey());
        signature.update(FirstDeviceProtocol.claimMessage(origin, requestId));
        return Base64.getUrlEncoder().withoutPadding().encodeToString(signature.sign());
    }
}
