package cn.yunjiuzhang.billing;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Network-free, conservative HTTPS origin matching. No DNS resolution. */
public final class OriginPolicy {
    private static final Pattern AUTHORITY = Pattern.compile(
            "([A-Za-z0-9.-]+)(?::([1-9][0-9]{0,4}))?");
    private static final Pattern LABEL = Pattern.compile(
            "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?");
    private final String host;
    private final int port;

    private OriginPolicy(String host, int port) {
        this.host = host;
        this.port = port;
    }

    public static OriginPolicy fromBuildOrigin(String value) {
        if (value == null) throw new IllegalArgumentException("Origin must be explicit or empty.");
        if (value.isEmpty()) return new OriginPolicy(null, -1);
        URI uri = parseHttps(value);
        String path = uri.getRawPath();
        if (!(path == null || path.isEmpty() || "/".equals(path))
                || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("Configure an HTTPS origin, without path, query or fragment.");
        }
        return fromUri(uri);
    }

    public boolean isConfigured() { return host != null; }

    public String normalizedOrigin() {
        if (!isConfigured()) return "";
        return "https://" + host + (port == 443 ? "" : ":" + port);
    }

    public String entryUrl() {
        if (!isConfigured()) throw new IllegalStateException("Business origin is not configured.");
        return normalizedOrigin() + "/mobile#home";
    }

    public boolean allowsNavigation(String target) {
        if (!isConfigured()) return false;
        try {
            OriginPolicy candidate = fromUri(parseHttps(target));
            return host.equals(candidate.host) && port == candidate.port;
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    private static URI parseHttps(String value) {
        if (value == null || value.isEmpty()) throw new IllegalArgumentException("Missing HTTPS URL.");
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (character <= 0x20 || character == 0x7f || character == '\\') {
                throw new IllegalArgumentException("Whitespace, control characters and backslashes are prohibited.");
            }
        }
        try {
            URI uri = new URI(value);
            if (uri.isOpaque() || !"https".equalsIgnoreCase(uri.getScheme())
                    || uri.getRawUserInfo() != null || uri.getRawAuthority() == null) {
                throw new IllegalArgumentException("An absolute HTTPS URL without user information is required.");
            }
            // Validate the raw authority, not a decoded/normalized hostname.
            fromUri(uri);
            return uri;
        } catch (URISyntaxException invalid) {
            throw new IllegalArgumentException("Invalid HTTPS URL.", invalid);
        }
    }

    private static OriginPolicy fromUri(URI uri) {
        Matcher authority = AUTHORITY.matcher(uri.getRawAuthority());
        if (!authority.matches()) {
            throw new IllegalArgumentException("Only ASCII DNS names or canonical IPv4 hosts are supported.");
        }
        String host = authority.group(1).toLowerCase(Locale.ROOT);
        validateHost(host);
        int port = authority.group(2) == null ? 443 : Integer.parseInt(authority.group(2));
        if (port < 1 || port > 65535) throw new IllegalArgumentException("Invalid HTTPS port.");
        return new OriginPolicy(host, port);
    }

    private static void validateHost(String host) {
        if (host.length() > 253 || host.endsWith(".")) {
            throw new IllegalArgumentException("Invalid hostname.");
        }
        if (host.matches("[0-9.]+")) {
            String[] octets = host.split("\\.", -1);
            if (octets.length != 4) throw new IllegalArgumentException("Canonical IPv4 required.");
            for (String octet : octets) {
                if (!octet.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(octet) > 255) {
                    throw new IllegalArgumentException("Canonical IPv4 required.");
                }
            }
            return;
        }
        for (String label : host.split("\\.", -1)) {
            if (!LABEL.matcher(label).matches()) throw new IllegalArgumentException("Invalid DNS hostname.");
        }
    }
}
