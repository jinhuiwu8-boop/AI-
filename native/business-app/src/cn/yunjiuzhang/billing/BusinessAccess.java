package cn.yunjiuzhang.billing;

/** Legacy builds remain closed. W33 additionally requires a validated native claim. */
public final class BusinessAccess {
    public static final String INTEGRATED_UA_TOKEN = "YJZIntegrated/1";
    private BusinessAccess() { }

    public static boolean canOpenWorkbench() { return false; }

    public static boolean canRequest(OriginPolicy origin, String url, String method) {
        // A configured origin is an address, never an authorization result.
        return canOpenWorkbench() && origin != null && origin.allowsNavigation(url)
                && "GET".equals(method);
    }

    public static boolean canOpenWorkbench(boolean featureEnabled, OriginPolicy origin, boolean claimedSession) {
        return featureEnabled && origin != null && origin.isConfigured() && claimedSession;
    }

    public static boolean canRequest(boolean featureEnabled, boolean claimedSession, OriginPolicy origin, String url, String method) {
        return canRequest(featureEnabled, claimedSession, false, origin, url, method);
    }

    public static boolean canRequest(boolean featureEnabled, boolean claimedSession, boolean integratedTrial,
            OriginPolicy origin, String url, String method) {
        if (!canOpenWorkbench(featureEnabled, origin, claimedSession) || !origin.allowsNavigation(url)) return false;
        if ("GET".equals(method)) return true;
        if (!"POST".equals(method)) return false;
        try {
            java.net.URI parsed = new java.net.URI(url);
            if (parsed.getRawQuery() != null || parsed.getRawFragment() != null) return false;
            // W33 is a synthetic electronic-sale slice. The server also checks
            // the mode, active binding and session for every business request.
            String path = parsed.getRawPath();
            if ("/api/app/sales".equals(path)) return true;
            return integratedTrial && ("/api/returns".equals(path)
                    || "/api/app-recognition/text".equals(path) || "/api/app-recognition/voice".equals(path)
                    || "/api/print-attempts".equals(path));
        } catch (java.net.URISyntaxException invalid) { return false; }
    }
}
