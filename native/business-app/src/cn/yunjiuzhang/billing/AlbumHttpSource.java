package cn.yunjiuzhang.billing;

import java.io.InputStream;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;

/** Fixed-origin GET only, no redirects, no browser or third-party credentials. */
final class AlbumHttpSource implements AlbumSave.Source {
    interface ConnectionFactory { HttpsURLConnection open(URL url) throws Exception; }
    private final OriginPolicy origin;
    private final ConnectionFactory connections;
    private volatile HttpsURLConnection active;
    AlbumHttpSource(OriginPolicy origin) { this(origin, url -> (HttpsURLConnection) url.openConnection()); }
    AlbumHttpSource(OriginPolicy origin, ConnectionFactory connections) {
        if (origin == null || !origin.isConfigured()) throw new IllegalArgumentException("Configured origin required");
        this.origin = origin; this.connections = connections;
    }
    @Override public AlbumSave.Reply open(String path, String cookie) throws Exception {
        if (!path.matches("/api/documents/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.png")
                || cookie == null || !cookie.equals(AlbumPolicy.sessionCookie(cookie))) throw new IllegalArgumentException();
        final HttpsURLConnection connection = connections.open(new URL(origin.normalizedOrigin() + path));
        active = connection;
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(20000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Cookie", cookie);
            connection.setRequestProperty("Accept", "image/png");
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("Cache-Control", "no-store");
            final int status = connection.getResponseCode();
            return new AlbumSave.Reply() {
                private final long deadline = System.nanoTime() + 45000000000L;
                public int status() { return status; }
                public String contentType() { return connection.getContentType(); }
                public long length() { return connection.getContentLengthLong(); }
                public InputStream stream() throws Exception {
                    return new java.io.FilterInputStream(connection.getInputStream()) {
                        @Override public int read(byte[] buffer, int offset, int length) throws java.io.IOException {
                            if (System.nanoTime() > deadline) throw new java.io.IOException("Album response deadline");
                            return super.read(buffer, offset, length);
                        }
                    };
                }
                public void close() { connection.disconnect(); if (active == connection) active = null; }
            };
        } catch (Exception failure) { connection.disconnect(); if (active == connection) active = null; throw failure; }
    }
    void cancel() { HttpsURLConnection connection = active; if (connection != null) connection.disconnect(); }
}
