package cn.yunjiuzhang.billing;

import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import javax.net.ssl.HttpsURLConnection;

/** Synchronous bounded native HTTPS transport. Activity owns its background executor. */
final class FirstDeviceClient {
    static final class Failure extends Exception {
        final String code;
        final boolean startNewChallenge;
        Failure(String code, boolean startNewChallenge) { this.code = code; this.startNewChallenge = startNewChallenge; }
        String userMessage() {
            switch (code) {
                case "APP_APPROVAL_REQUIRED": return "尚未收到浏览器批准。请在浏览器完成确认后，再点击继续。";
                case "APP_CHALLENGE_EXPIRED": return "本次申请已到期或已使用，请重新申请；已绑定的本机可重新核验。";
                case "APP_DEVICE_ALREADY_BOUND": return "账号已有其他手机绑定。请按已确认的换机或恢复流程处理。";
                case "APP_DEVICE_REVOKED": return "此手机授权已撤销，不能继续打开工作台。";
                case "NETWORK_UNCERTAIN": return "网络未返回完整结果。请重试申请，由服务器核对同一手机的绑定状态。";
                case "DEVICE_KEY_UNAVAILABLE": return "手机无法使用所需的安全密钥，请保留当前状态并反馈。";
                case "REDIRECT_REJECTED": return "服务返回了未允许的跳转，请核对服务配置。";
                case "RATE_LIMITED": return "申请暂时过于频繁，请稍后重试。";
                default: return "服务未返回可验证的授权结果，尚未打开工作台。请稍后重试或反馈。";
            }
        }
    }
    static final class Challenge {
        final String requestId;
        final String approvalUrl;
        Challenge(String requestId, String approvalUrl) { this.requestId = requestId; this.approvalUrl = approvalUrl; }
    }
    private static final class Reply {
        final JSONObject data;
        final Map<String, List<String>> headers;
        Reply(JSONObject data, Map<String, List<String>> headers) { this.data = data; this.headers = headers; }
    }
    private final OriginPolicy origin;
    private final DeviceSigningKey key;
    private volatile HttpsURLConnection activeConnection;
    private volatile boolean closed;

    FirstDeviceClient(OriginPolicy origin) {
        if (origin == null || !origin.isConfigured()) throw new IllegalArgumentException("Configured service required.");
        this.origin = origin;
        this.key = new DeviceSigningKey(origin);
    }

    Challenge challenge() throws Failure {
        String publicKey;
        try { publicKey = key.publicKey(); }
        catch (Exception unavailable) { throw new Failure("DEVICE_KEY_UNAVAILABLE", false); }
        try {
            JSONObject input = new JSONObject().put("publicKey", publicKey);
            Reply reply = post("/api/app-access/challenge", input);
            Object id = reply.data.opt("requestId");
            Object approval = reply.data.opt("approvalUrl");
            if (!(id instanceof String) || !reply.data.has("approvalUrl")
                    || !(approval == JSONObject.NULL || approval instanceof String)) throw new IllegalArgumentException();
            String requestId = FirstDeviceProtocol.requestId((String) id);
            String approvalUrl = FirstDeviceProtocol.approvalUrl(requestId, approval == JSONObject.NULL ? null : (String) approval);
            return new Challenge(requestId, approvalUrl);
        } catch (Failure failure) { throw failure; }
        catch (Exception invalid) { throw new Failure("INVALID_RESPONSE", true); }
    }

    String claim(String requestId) throws Failure {
        String signature;
        try { FirstDeviceProtocol.requestId(requestId); signature = key.sign(requestId); }
        catch (Exception unavailable) { throw new Failure("DEVICE_KEY_UNAVAILABLE", false); }
        try {
            Reply reply = post("/api/app-access/claim", new JSONObject().put("requestId", requestId).put("signature", signature));
            if (!Boolean.TRUE.equals(reply.data.opt("authorized"))) throw new IllegalArgumentException();
            return FirstDeviceProtocol.sessionCookie(reply.headers);
        } catch (Failure failure) { throw failure; }
        catch (Exception invalid) { throw new Failure("INVALID_RESPONSE", true); }
    }

    private Reply post(String path, JSONObject payload) throws Failure {
        if (closed) throw new Failure("CANCELLED", true);
        HttpsURLConnection connection = null;
        long deadline = System.nanoTime() + 45000000000L;
        try {
            String target = origin.normalizedOrigin() + path;
            if (!origin.allowsNavigation(target) || !("/api/app-access/challenge".equals(path) || "/api/app-access/claim".equals(path))) {
                throw new Failure("INVALID_RESPONSE", true);
            }
            connection = (HttpsURLConnection) new URL(target).openConnection();
            activeConnection = connection;
            if (closed) throw new Failure("CANCELLED", true);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(20000);
            connection.setUseCaches(false);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Origin", origin.normalizedOrigin());
            connection.setRequestProperty("Cookie", "");
            connection.setRequestProperty("Cache-Control", "no-store");
            byte[] input = payload.toString().getBytes(StandardCharsets.UTF_8);
            if (input.length > 4096) throw new Failure("INVALID_RESPONSE", true);
            connection.setFixedLengthStreamingMode(input.length);
            try (OutputStream output = connection.getOutputStream()) { output.write(input); }
            int status = connection.getResponseCode();
            if (status >= 300 && status < 400) throw new Failure("REDIRECT_REJECTED", true);
            String contentType = connection.getContentType();
            if (contentType == null || !contentType.toLowerCase(java.util.Locale.ROOT).matches("application/json(?:\\s*;.*)?")) {
                throw new Failure("INVALID_RESPONSE", true);
            }
            long declared = connection.getContentLengthLong();
            if (declared > 32768) throw new Failure("INVALID_RESPONSE", true);
            byte[] body;
            InputStream source = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (source == null) throw new Failure("INVALID_RESPONSE", true);
            try (InputStream stream = source; ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[2048];
                int count;
                while ((count = stream.read(buffer)) != -1) {
                    if (closed || System.nanoTime() > deadline) throw new Failure("NETWORK_UNCERTAIN", true);
                    if (bytes.size() + count > 32768) throw new Failure("INVALID_RESPONSE", true);
                    bytes.write(buffer, 0, count);
                }
                body = bytes.toByteArray();
            }
            JSONObject envelope = new JSONObject(new String(body, StandardCharsets.UTF_8));
            if (status == 200 && Boolean.TRUE.equals(envelope.opt("ok")) && envelope.opt("data") instanceof JSONObject) {
                return new Reply(envelope.getJSONObject("data"), connection.getHeaderFields());
            }
            if (Boolean.FALSE.equals(envelope.opt("ok")) && envelope.opt("error") instanceof JSONObject) {
                Object code = envelope.getJSONObject("error").opt("code");
                if (status == 409 && "APP_APPROVAL_REQUIRED".equals(code)) throw new Failure((String) code, false);
                if (status == 410 && "APP_CHALLENGE_EXPIRED".equals(code)) throw new Failure((String) code, true);
                if (status == 409 && "APP_DEVICE_ALREADY_BOUND".equals(code)) throw new Failure((String) code, true);
                if (status == 403 && "APP_DEVICE_REVOKED".equals(code)) throw new Failure((String) code, true);
                if (status == 429) throw new Failure("RATE_LIMITED", false);
            }
            throw new Failure("INVALID_RESPONSE", true);
        } catch (Failure failure) { throw failure; }
        catch (java.io.IOException network) { throw new Failure("NETWORK_UNCERTAIN", true); }
        catch (Exception invalid) { throw new Failure("INVALID_RESPONSE", true); }
        finally {
            if (connection != null) connection.disconnect();
            if (activeConnection == connection) activeConnection = null;
        }
    }

    void close() {
        closed = true;
        HttpsURLConnection connection = activeConnection;
        if (connection != null) connection.disconnect();
    }
}
