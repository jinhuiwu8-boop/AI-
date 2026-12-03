package cn.yunjiuzhang.billing;

/** New W30 source checks only. Does not read an APK, use Android, DNS or network. */
public final class OriginPolicyTest {
    private static int checked;

    private static void check(boolean value, String label) {
        checked++;
        if (!value) throw new AssertionError(label);
    }

    private static void reject(String value) {
        boolean rejected = false;
        try { OriginPolicy.fromBuildOrigin(value); }
        catch (IllegalArgumentException expected) { rejected = true; }
        check(rejected, "Configured origin should be rejected: " + value);
    }

    public static void main(String[] arguments) {
        OriginPolicy none = OriginPolicy.fromBuildOrigin("");
        check(!none.isConfigured(), "Unconfigured is offline");
        check(!none.allowsNavigation("https://shop.example/mobile"), "No unconfigured navigation");
        boolean noEntry = false;
        try { none.entryUrl(); } catch (IllegalStateException expected) { noEntry = true; }
        check(noEntry, "No entry URL without explicit origin");
        OriginPolicy shop = OriginPolicy.fromBuildOrigin("HTTPS://Shop.Example:443/");
        check("https://shop.example".equals(shop.normalizedOrigin()), "Case and default port normalize");
        check("https://shop.example/mobile#home".equals(shop.entryUrl()), "Exact mobile homepage");
        String[] allowed = { "https://shop.example/mobile#home", "https://SHOP.EXAMPLE:443/api/bootstrap",
                "https://shop.example/mobile?query=1#orders", "https://shop.example/api/documents/a%20b" };
        for (String target : allowed) check(shop.allowsNavigation(target), "Same origin " + target);
        String[] denied = { "http://shop.example/mobile", "https://shop.example.evil/mobile",
                "https://evil.shop.example/mobile", "https://shop.example:444/mobile",
                "https://shop.example@evil.example/mobile", "https://user@shop.example/mobile",
                "https://shop%2eexample/mobile", "https://shop.example./mobile", "https://shop.example\\@evil.example/",
                "file:///mobile", "data:text/html,hi", "javascript:alert(1)", "//shop.example/mobile",
                "https://shop.example:0443/mobile", "https://shop.example:0/mobile",
                "https://shop.example:65536/mobile", "https://shop.example/\n", null };
        for (String target : denied) check(!shop.allowsNavigation(target), "Denied " + target);
        String[] invalidOrigins = { "http://shop.example", "//shop.example", "https:shop.example",
                "https://shop.example/mobile", "https://shop.example//", "https://shop.example?x=1",
                "https://shop.example#home", "https://shop.example?", "https://shop.example#",
                "https://user@shop.example", "https://shop.example:0", "https://shop.example:65536",
                "https://shop.example:0443", " https://shop.example", "https://shop.example ",
                "https://shop.example\\", "https://shop%2eexample", "https://商店.example",
                "https://shop.example.", "https://-bad.example", "https://bad-.example", "https://bad..example",
                "https://127.01.0.1", "https://127.1", "https://2130706433", "https://256.0.0.1",
                "https://[::1]", "https://shop.example\u007f", null };
        for (String invalid : invalidOrigins) reject(invalid);
        OriginPolicy custom = OriginPolicy.fromBuildOrigin("https://shop.example:8443");
        check(custom.allowsNavigation("https://shop.example:8443/mobile#home"), "Explicit port accepted");
        check(!custom.allowsNavigation("https://shop.example/mobile#home"), "Custom port is exact");
        OriginPolicy ipv4 = OriginPolicy.fromBuildOrigin("https://192.0.2.1:65535/");
        check("https://192.0.2.1:65535".equals(ipv4.normalizedOrigin()), "Canonical IPv4");
        check(!BusinessAccess.canOpenWorkbench(), "No client authorization bypass");
        check(!BusinessAccess.canRequest(shop, shop.entryUrl(), "GET"), "No prepared-origin network request");
        check(!BusinessAccess.canRequest(shop, "https://shop.example/api/orders", "POST"), "No business write");
        check(!BusinessAccess.canRequest(shop, "https://shop.example/api/orders", "DELETE"), "No destructive write");
        System.out.println("W30 origin/access checks passed: " + checked);
    }
}
