package cn.yunjiuzhang.billing;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** Pure protocol boundaries. No networking, Android APIs, keys or credentials. */
public final class FirstDeviceProtocol {
    public static final String APPROVAL_PREFIX = "https://yunjiuzhang-ai-cashier.jinhuiwu8.chatgpt.site/api/app-device/approve?requestId=";
    private FirstDeviceProtocol() { }

    public static String requestId(String value) {
        if (value == null || !value.matches("[0-9a-f]{32}")) {
            throw new IllegalArgumentException("Invalid first-device request identity.");
        }
        return value;
    }

    public static String approvalUrl(String id, String value) {
        requestId(id);
        if (value == null) return null;
        if (!(APPROVAL_PREFIX + id).equals(value)) {
            throw new IllegalArgumentException("Untrusted approval URL.");
        }
        return value;
    }

    public static byte[] claimMessage(OriginPolicy origin, String id) {
        if (origin == null || !origin.isConfigured()) throw new IllegalArgumentException("Missing service origin.");
        return ("W33-APP-DEVICE-CLAIM/1\n" + origin.normalizedOrigin() + "\n" + requestId(id))
                .getBytes(StandardCharsets.UTF_8);
    }

    public static String sessionCookie(Map<String, List<String>> headers) {
        List<String> candidates = new ArrayList<>();
        if (headers != null) for (Map.Entry<String, List<String>> header : headers.entrySet()) {
            if (header.getKey() != null && "set-cookie".equalsIgnoreCase(header.getKey()) && header.getValue() != null) {
                for (String value : header.getValue()) {
                    if (value != null && value.trim().startsWith("__Host-billing_app=")) candidates.add(value);
                }
            }
        }
        if (candidates.size() != 1) throw new IllegalArgumentException("One application session cookie is required.");
        return validateSessionCookie(candidates.get(0));
    }

    public static String validateSessionCookie(String value) {
        if (value == null || value.length() > 512) throw new IllegalArgumentException("Invalid application cookie.");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 0x20 || c > 0x7e) throw new IllegalArgumentException("Invalid application cookie characters.");
        }
        String[] parts = value.split(";", -1);
        if (!parts[0].matches("__Host-billing_app=[0-9a-f]{64}")) {
            throw new IllegalArgumentException("Invalid application cookie identity.");
        }
        Set<String> seen = new HashSet<>();
        for (int i = 1; i < parts.length; i++) {
            String attribute = parts[i].trim();
            int equals = attribute.indexOf('=');
            String name = (equals < 0 ? attribute : attribute.substring(0, equals)).toLowerCase(Locale.ROOT);
            String content = equals < 0 ? null : attribute.substring(equals + 1);
            if (!seen.add(name)) throw new IllegalArgumentException("Duplicate cookie attribute.");
            boolean valid = ("path".equals(name) && "/".equals(content))
                    || (("secure".equals(name) || "httponly".equals(name)) && content == null)
                    || ("samesite".equals(name) && "Strict".equalsIgnoreCase(content))
                    || ("max-age".equals(name) && "2700".equals(content));
            if (!valid) throw new IllegalArgumentException("Unexpected cookie attribute.");
        }
        if (!seen.contains("path") || !seen.contains("secure") || !seen.contains("httponly") || !seen.contains("samesite")) {
            throw new IllegalArgumentException("Required cookie protection is missing.");
        }
        return value;
    }
}
