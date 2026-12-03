package cn.yunjiuzhang.billing;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import java.io.OutputStream;
import java.io.IOException;

/** API29+ scoped storage. No file paths outside MediaStore and no storage permission. */
final class AlbumMediaStore implements AlbumSave.Store {
    private final ContentResolver resolver;
    AlbumMediaStore(ContentResolver resolver) { this.resolver = resolver; }
    public Object insert(String fileName) throws Exception {
        ContentValues values = new ContentValues();
        values.put(MediaStore.Images.Media.DISPLAY_NAME, fileName);
        values.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
        values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/云酒账");
        values.put(MediaStore.Images.Media.IS_PENDING, 1);
        return resolver.insert(MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
    }
    public OutputStream open(Object row) throws Exception {
        final ParcelFileDescriptor descriptor = resolver.openFileDescriptor((Uri) row, "w");
        if (descriptor == null) throw new IOException("No MediaStore descriptor");
        final ParcelFileDescriptor.AutoCloseOutputStream output = new ParcelFileDescriptor.AutoCloseOutputStream(descriptor);
        return new java.io.FilterOutputStream(output) {
            @Override public void write(byte[] bytes, int offset, int length) throws IOException {
                output.write(bytes, offset, length);
            }
            @Override public void close() throws IOException {
                try { flush(); output.getFD().sync(); }
                finally { output.close(); }
            }
        };
    }
    public void publish(Object row) throws Exception {
        ContentValues values = new ContentValues();
        values.put(MediaStore.Images.Media.IS_PENDING, 0);
        if (resolver.update((Uri) row, values, null, null) != 1) throw new IOException("Album publish failed");
    }
    public void delete(Object row) throws Exception {
        if (resolver.delete((Uri) row, null, null) != 1) throw new IOException("Album cleanup failed");
    }
}
