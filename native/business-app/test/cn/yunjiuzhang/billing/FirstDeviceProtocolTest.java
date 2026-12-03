package cn.yunjiuzhang.billing;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Offline public synthetic values only; no Android runtime, keys, network or APK. */
public final class FirstDeviceProtocolTest {
    private static int checked;
    private static final String ID = "0123456789abcdef0123456789abcdef";
    private static final String TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    private static final String COOKIE = "__Host-billing_app=" + TOKEN + "; Path=/; Secure; HttpOnly; SameSite=Strict";
    private static void check(boolean condition, String label) {
        checked++;
        if (!condition) throw new AssertionError(label);
    }
    private static void reject(Runnable action, String label) {
        boolean rejected = false;
        try { action.run(); } catch (IllegalArgumentException expected) { rejected = true; }
        check(rejected, label);
    }
    public static void main(String[] arguments) {
        OriginPolicy origin = OriginPolicy.fromBuildOrigin("HTTPS://Billing.Example:443/");
        check(ID.equals(FirstDeviceProtocol.requestId(ID)), "Lowercase request accepted");
        for (String id : new String[] { null, "", ID.toUpperCase(java.util.Locale.ROOT), ID + "0", ID.substring(1), ID + "\n", "../" + ID }) {
            reject(() -> FirstDeviceProtocol.requestId(id), "Malformed request rejected");
        }
        String expected = "W33-APP-DEVICE-CLAIM/1\nhttps://billing.example\n" + ID;
        check(Arrays.equals(expected.getBytes(StandardCharsets.UTF_8), FirstDeviceProtocol.claimMessage(origin, ID)), "Exact domain-separated UTF8 claim bytes");
        check(!Arrays.equals(FirstDeviceProtocol.claimMessage(origin, ID),
                FirstDeviceProtocol.claimMessage(OriginPolicy.fromBuildOrigin("https://billing.example:8443"), ID)), "Port changes signature scope");
        reject(() -> FirstDeviceProtocol.claimMessage(OriginPolicy.fromBuildOrigin(""), ID), "No unconfigured signature scope");
        String approval = FirstDeviceProtocol.APPROVAL_PREFIX + ID;
        check(approval.equals(FirstDeviceProtocol.approvalUrl(ID, approval)), "Exact approval URL accepted");
        check(FirstDeviceProtocol.approvalUrl(ID, null) == null, "Already-bound null URL accepted");
        for (String url : new String[] { "", approval + "#home", approval + "&other=1", approval.replace(ID, "abcdef0123456789abcdef0123456789"),
                approval.replace("https:", "http:"), approval.replace("chatgpt.site", "chatgpt.site.evil"),
                approval.replace("/api/app-device/", "/api/other/"), approval.replace("?requestId=", "?requestId=%30"),
                approval.replace("https://", "https://user@"), approval.replace("chatgpt.site/", "chatgpt.site:443/"), approval + "\n" }) {
            reject(() -> FirstDeviceProtocol.approvalUrl(ID, url), "Untrusted approval rejected");
        }
        check(COOKIE.equals(FirstDeviceProtocol.validateSessionCookie(COOKIE)), "Protected session accepted");
        check((COOKIE + "; Max-Age=2700").equals(FirstDeviceProtocol.validateSessionCookie(COOKIE + "; Max-Age=2700")), "Contract max age accepted");
        FirstDeviceProtocol.validateSessionCookie("__Host-billing_app=" + TOKEN + "; samesite=strict; httponly; secure; path=/");
        check(true, "Attribute order and casing accepted");
        for (String cookie : new String[] { null, "", COOKIE.replace(TOKEN, TOKEN.toUpperCase(java.util.Locale.ROOT)),
                COOKIE.replace(TOKEN, TOKEN.substring(1)), COOKIE.replace("__Host-billing_app", "billing_app"),
                COOKIE.replace("; Secure", ""), COOKIE.replace("; HttpOnly", ""), COOKIE.replace("; SameSite=Strict", ""),
                COOKIE.replace("Path=/", "Path=/mobile"), COOKIE.replace("SameSite=Strict", "SameSite=None"),
                COOKIE + "; Domain=billing.example", COOKIE + "; Path=/", COOKIE + "; Max-Age=0", COOKIE + "; Max-Age=3600",
                COOKIE + "; Unexpected=yes", COOKIE + "\r\nInjected: yes", COOKIE + ", other=value", COOKIE + ";" }) {
            reject(() -> FirstDeviceProtocol.validateSessionCookie(cookie), "Unsafe session cookie rejected");
        }
        Map<String, List<String>> headers = new LinkedHashMap<>();
        headers.put(null, Collections.singletonList("HTTP/1.1 200 OK"));
        headers.put("sEt-CoOkIe", Arrays.asList("other_cookie=ignored; Path=/", COOKIE));
        check(COOKIE.equals(FirstDeviceProtocol.sessionCookie(headers)), "Only target cookie is transferred");
        reject(() -> FirstDeviceProtocol.sessionCookie(null), "No absent response cookie");
        headers.put("sEt-CoOkIe", Arrays.asList(COOKIE, COOKIE));
        reject(() -> FirstDeviceProtocol.sessionCookie(headers), "No duplicate target session");

        check(!BusinessAccess.canOpenWorkbench(), "Legacy gate remains closed");
        check(!BusinessAccess.canOpenWorkbench(false, origin, true), "Feature flag required");
        check(!BusinessAccess.canOpenWorkbench(true, OriginPolicy.fromBuildOrigin(""), true), "Origin required");
        check(!BusinessAccess.canOpenWorkbench(true, origin, false), "Validated claim required");
        check(BusinessAccess.canOpenWorkbench(true, origin, true), "Claimed configured W33 may open");
        check(BusinessAccess.canRequest(true, true, origin, origin.entryUrl(), "GET"), "Same-origin entry accepted");
        for (String path : new String[] { "/api/app/sales" }) {
            check(BusinessAccess.canRequest(true, true, origin, "https://billing.example" + path, "POST"), "Necessary POST accepted");
        }
        for (String url : new String[] { "https://evil.example/api/app/sales", "https://billing.example:8443/api/app/sales",
                "http://billing.example/api/app/sales", "file:///api/app/sales", "https://billing.example/api/edge/print/claim",
                "https://billing.example/api/devices", "https://billing.example/api/app-access/claim", "https://billing.example/api/source-pairing/confirm",
                "https://billing.example/api/prices/save", "https://billing.example/api/prices/restore", "https://billing.example/api/returns",
                "https://billing.example/api/customers", "https://billing.example/api/products", "https://billing.example/api/print-attempts",
                "https://billing.example/api/print-attempts/abc-123/reprint", "https://billing.example/api/orders/abc-123/corrections",
                "https://billing.example/api/app-recognition/text", "https://billing.example/api/app-recognition/voice", "https://billing.example/api/customer-data/customers",
                "https://billing.example/api/%61pp/sales", "https://billing.example/api/app/sales?other=1", "https://billing.example/api/app/sales#fragment" }) {
            check(!BusinessAccess.canRequest(true, true, origin, url, "POST"), "Foreign or unrelated POST blocked");
        }
        check(!BusinessAccess.canRequest(false, true, origin, "https://billing.example/api/app/sales", "POST"), "Disabled flag blocks POST");
        check(!BusinessAccess.canRequest(true, false, origin, "https://billing.example/api/app/sales", "POST"), "Missing claim blocks POST");
        check(!BusinessAccess.canRequest(true, true, origin, "https://billing.example/api/app/sales", "DELETE"), "Unsupported method blocked");
        System.out.println("W33 protocol/access checks passed: " + checked);
    }
}
