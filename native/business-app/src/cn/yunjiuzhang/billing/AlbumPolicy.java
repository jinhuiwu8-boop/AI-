package cn.yunjiuzhang.billing;

import java.net.URI;
import java.net.URLDecoder;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Closed URL command grammar; this is not a general purpose native bridge. */
public final class AlbumPolicy {
    public static final String UA_TOKEN = "YJZAlbum/1";
    public static final int MAX_BYTES = 16 * 1024 * 1024;
    private static final String PREFIX = "/mobile-native/album/";
    private static final Pattern PATH = Pattern.compile(PREFIX
            + "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/([0-9a-f]{64})");
    private static final Pattern COOKIE = Pattern.compile("__Host-billing_app=[0-9a-f]{64}");

    private AlbumPolicy() { }
    public static final class Document {
        public final String id;
        public final String sha256;
        private Document(String id, String sha256) { this.id = id; this.sha256 = sha256; }
        public String path() { return "/api/documents/" + id + ".png"; }
        public String fileName() { return "bill-" + id + ".png"; }
    }

    /** Reserve malformed and encoded variants as well, so they never hit the network. */
    public static boolean isReserved(String url) {
        if (url == null) return false;
        String probe = url;
        for (int i = 0; i < 8; i++) {
            if (probe.toLowerCase(java.util.Locale.ROOT).contains("/mobile-native/album")) return true;
            try {
                String decoded = URLDecoder.decode(probe, "UTF-8");
                if (decoded.equals(probe)) break;
                probe = decoded;
            } catch (Exception malformed) { break; }
        }
        return false;
    }

    public static Document accept(OriginPolicy origin, String topUrl, String target,
            String method, boolean mainFrame, boolean gesture, boolean redirect, boolean authorized) {
        if (!authorized || !mainFrame || !gesture || redirect || !"GET".equals(method)
                || origin == null || !origin.allowsNavigation(topUrl) || !origin.allowsNavigation(target)) return null;
        try {
            URI top = new URI(topUrl), uri = new URI(target);
            // Only the authorized business document may issue the command, not an image or error page.
            if (!"/mobile".equals(top.getRawPath()) || top.getRawQuery() != null
                    || uri.getRawQuery() != null || uri.getRawFragment() != null) return null;
            Matcher match = PATH.matcher(uri.getRawPath());
            if (!match.matches() || !target.equals(origin.normalizedOrigin() + uri.getRawPath())) return null;
            return new Document(match.group(1), match.group(2));
        } catch (Exception invalid) { return null; }
    }

    /** Forward precisely one known session cookie, never other browser cookies. */
    public static String sessionCookie(String header) {
        if (header == null || header.indexOf('\r') >= 0 || header.indexOf('\n') >= 0) return null;
        String found = null;
        for (String part : header.split(";")) {
            String value = part.trim();
            if (!value.startsWith("__Host-billing_app=")) continue;
            if (found != null || !COOKIE.matcher(value).matches()) return null;
            found = value;
        }
        return found;
    }
}
