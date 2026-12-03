package cn.yunjiuzhang.billing;

/** Legacy builds remain closed. W33 additionally requires a validated native claim. */
public final class BusinessAccess {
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
        if (!canOpenWorkbench(featureEnabled, origin, claimedSession) || !origin.allowsNavigation(url)) return false;
        if ("GET".equals(method)) return true;
        if (!"POST".equals(method)) return false;
        try {
            java.net.URI parsed = new java.net.URI(url);
            if (parsed.getRawQuery() != null || parsed.getRawFragment() != null) return false;
            // W33 is a synthetic electronic-sale slice. The server also checks
            // the mode, active binding and session for every business request.
            return "/api/app/sales".equals(parsed.getRawPath());
        } catch (java.net.URISyntaxException invalid) { return false; }
    }
}
