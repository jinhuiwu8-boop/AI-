package cn.yunjiuzhang.billing;

import android.content.res.AssetManager;
import android.graphics.Bitmap;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import java.io.DataInputStream;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.util.Arrays;

/** The APK owns the OCR models. This source also compiles in builds without an inference runtime. */
final class PhotoImage {
    private static final String DET = "det.onnx", REC = "rec.onnx", DICT = "keys.txt";

    static boolean available(AssetManager assets) {
        try {
            String[] names = assets.list("ocr");
            return names != null && Arrays.asList(names).containsAll(Arrays.asList(DET, REC, DICT));
        } catch (IOException | RuntimeException unavailable) { return false; }
    }

    static final class Invalid extends IOException { }

    private static Bitmap decode(FileInputStream source) throws Invalid {
        byte[] bytes = null;
        try (DataInputStream stream = new DataInputStream(source)) {
            long length = source.getChannel().size();
            if (!PhotoSession.validLength(length)) throw new Invalid();
            bytes = new byte[(int) length];
            stream.readFully(bytes);
            if (stream.read() != -1) throw new Invalid();
            // Android ImageDecoder (API 28+) applies all eight EXIF orientations, including
            // reflections, and presents the oriented size here. Do not rotate a second time.
            return ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes)), (decoder, info, input) -> {
                int[] size = PhotoSession.targetSize(info.getSize().getWidth(), info.getSize().getHeight());
                if (info.isAnimated() || size == null || !"image/jpeg".equals(info.getMimeType()))
                    throw new IllegalArgumentException();
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB));
                decoder.setTargetSize(size[0], size[1]);
            });
        } catch (IOException | RuntimeException invalid) { throw new Invalid(); }
        finally { if (bytes != null) Arrays.fill(bytes, (byte) 0); }
    }

    static String recognize(AssetManager assets, FileInputStream file, PhotoSession.Job job) throws Exception {
        int[] pixels = null;
        try {
            if (job.discarded) return null;
            Bitmap bitmap = decode(file);
            int width, height;
            try {
                width = bitmap.getWidth();
                height = bitmap.getHeight();
                if (width > 1920 || height > 1920 || width <= 0 || height <= 0) throw new Invalid();
                if (job.discarded) return null;
                pixels = new int[width * height];
                bitmap.getPixels(pixels, 0, width, 0, 0, width, height);
            } finally { bitmap.recycle(); }
            if (job.discarded) return null;
            Method recognize = Class.forName("cn.yunjiuzhang.billing.PhotoOcr").getMethod("recognize",
                    int[].class, int.class, int.class, InputStream.class, InputStream.class, InputStream.class);
            try (InputStream det = assets.open("ocr/" + DET);
                 InputStream rec = assets.open("ocr/" + REC);
                 InputStream keys = assets.open("ocr/" + DICT)) {
                if (job.discarded) return null;
                return (String) recognize.invoke(null, pixels, width, height, det, rec, keys);
            }
        } finally {
            if (pixels != null) Arrays.fill(pixels, 0);
            try { file.close(); } catch (IOException ignored) { }
        }
    }
}
