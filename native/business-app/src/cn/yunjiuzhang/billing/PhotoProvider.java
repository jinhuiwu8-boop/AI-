package cn.yunjiuzhang.billing;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.UUID;

/** Private camera output. An incoming URI is only compared, never resolved into a filesystem path. */
public final class PhotoProvider extends ContentProvider {
    static final String AUTHORITY = "cn.yunjiuzhang.billing.photo";
    private static Output live;

    static final class Output {
        final Uri uri;
        final File file;
        Output(File file, String id) {
            this.file = file;
            uri = Uri.parse("content://" + AUTHORITY + "/" + id + ".jpg");
        }
    }

    private static File directory(Context context) {
        return new File(context.getCacheDir(), "camera-output");
    }

    @Override public void attachInfo(Context context, ProviderInfo info) {
        if (info.exported || !info.grantUriPermissions || !AUTHORITY.equals(info.authority))
            throw new SecurityException("Invalid camera provider configuration");
        super.attachInfo(context, info);
    }

    @Override public boolean onCreate() {
        // A new process never restores a capture. Remove private files left by process death.
        File[] stale = directory(getContext()).listFiles();
        if (stale != null) for (File file : stale) {
            if (file.getName().matches("shot-[0-9a-f]{32}\\.jpg") && file.isFile()) file.delete();
        }
        return true;
    }

    static synchronized Output reserve(Context context) throws IOException {
        if (live != null) return null;
        File dir = directory(context);
        if (!dir.isDirectory() && !dir.mkdir()) throw new IOException();
        String token = UUID.randomUUID().toString().replace("-", "");
        File target = new File(dir, "shot-" + token + ".jpg");
        if (!target.createNewFile()) throw new IOException();
        live = new Output(target, token);
        return live;
    }

    static synchronized void withdraw(Output output) {
        if (live == output) live = null;
    }

    private static Output matching(Uri uri) {
        return live != null && live.uri.equals(uri) ? live : null;
    }

    @Override public String getType(Uri uri) {
        synchronized (PhotoProvider.class) { return matching(uri) == null ? null : "image/jpeg"; }
    }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        synchronized (PhotoProvider.class) {
            Output output = matching(uri);
            if (output == null || !("w".equals(mode) || "wt".equals(mode) || "rw".equals(mode)
                    || "rwt".equals(mode) || "r".equals(mode))) throw new FileNotFoundException();
            return ParcelFileDescriptor.open(output.file, ParcelFileDescriptor.parseMode(mode));
        }
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        synchronized (PhotoProvider.class) {
            Output output = matching(uri);
            if (output == null) return null;
            if (projection == null) projection = new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
            MatrixCursor cursor = new MatrixCursor(projection, 1);
            MatrixCursor.RowBuilder row = cursor.newRow();
            for (String column : projection) {
                if (OpenableColumns.DISPLAY_NAME.equals(column)) row.add("capture.jpg");
                else if (OpenableColumns.SIZE.equals(column)) row.add(output.file.length());
                else row.add(null);
            }
            return cursor;
        }
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String selection, String[] args) { throw new UnsupportedOperationException(); }
}
