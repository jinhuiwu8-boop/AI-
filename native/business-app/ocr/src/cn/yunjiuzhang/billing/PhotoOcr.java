package cn.yunjiuzhang.billing;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;
import ai.onnxruntime.TensorInfo;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.FloatBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/** Offline PP-OCRv4, using the CPU provider and no Android or desktop graphics APIs. */
public final class PhotoOcr {
    private static final int MAX_INPUT_SIDE = 1920;
    private static final int DETECT_SIDE = 1280;
    private static final int RECOGNIZE_HEIGHT = 48;
    private static final int MAX_RECOGNIZE_WIDTH = 960;
    private static final int MAX_TEXT_LENGTH = 2500;
    private static final int KEY_COUNT = 6623;
    private static final int MAX_MODEL_BYTES = 16 * 1024 * 1024;
    private static final double MIN_CONFIDENCE = 0.60;

    private PhotoOcr() { }

    /** The caller owns the three streams and supplies an EXIF-oriented ARGB image. */
    public static synchronized String recognize(int[] argb, int width, int height, InputStream detector,
                                                InputStream recognizer, InputStream dictionary) throws Exception {
        if (argb == null || width <= 0 || height <= 0 || width > MAX_INPUT_SIDE || height > MAX_INPUT_SIDE
                || width * height != argb.length || detector == null || recognizer == null || dictionary == null) {
            throw new IllegalArgumentException("Invalid OCR input");
        }
        OrtEnvironment runtime = OrtEnvironment.getEnvironment();
        List<PhotoTextBoxes.Box> boxes = detect(runtime, argb, width, height, detector);
        if (boxes.isEmpty()) return "";

        List<String> keys = readKeys(dictionary);
        List<Reading> readings = new ArrayList<>();
        try (OrtSession.SessionOptions options = options();
             OrtSession session = runtime.createSession(readModel(recognizer), options)) {
            for (PhotoTextBoxes.Box box : boxes) {
                Reading upright = recognizeBox(runtime, session, argb, width, height, box, box.angle, keys);
                if (upright.confidence < 0.80 || Math.abs(box.angle) >= Math.PI / 3) {
                    Reading flipped = recognizeBox(runtime, session, argb, width, height, box, box.angle + Math.PI, keys);
                    if (flipped.confidence > upright.confidence + 0.04) upright = flipped;
                }
                if (upright.confidence >= MIN_CONFIDENCE && !upright.text.isEmpty()) readings.add(upright);
            }
        }
        return arrange(readings);
    }

    private static OrtSession.SessionOptions options() throws Exception {
        OrtSession.SessionOptions options = new OrtSession.SessionOptions();
        try {
            options.setIntraOpNumThreads(2);
            options.setInterOpNumThreads(1);
            return options;
        } catch (Exception error) {
            options.close();
            throw error;
        }
    }

    private static byte[] readModel(InputStream stream) throws IOException {
        byte[] model = readBounded(stream, MAX_MODEL_BYTES);
        if (model.length == 0) throw new IOException("Empty OCR model");
        return model;
    }

    private static byte[] readBounded(InputStream stream, int maxBytes) throws IOException {
        java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int count;
        while ((count = stream.read(chunk)) != -1) {
            if (count == 0) {
                int next = stream.read();
                if (next < 0) break;
                if (bytes.size() == maxBytes) throw new IOException("Oversized OCR asset");
                bytes.write(next);
                continue;
            }
            if (bytes.size() + count > maxBytes) throw new IOException("Oversized OCR asset");
            bytes.write(chunk, 0, count);
        }
        return bytes.toByteArray();
    }

    private static List<String> readKeys(InputStream stream) throws IOException {
        List<String> keys = new ArrayList<>(KEY_COUNT + 2);
        keys.add("");
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                new java.io.ByteArrayInputStream(readBounded(stream, 128 * 1024)),
                StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                        .onUnmappableCharacter(CodingErrorAction.REPORT)))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.codePointCount(0, line.length()) != 1 || keys.size() > KEY_COUNT) {
                    throw new IOException("Invalid OCR dictionary");
                }
                keys.add(line);
            }
        }
        if (keys.size() != KEY_COUNT + 1) throw new IOException("Incomplete OCR dictionary");
        keys.add(" ");
        return keys;
    }

    private static List<PhotoTextBoxes.Box> detect(OrtEnvironment runtime, int[] pixels, int width, int height,
                                                   InputStream detector) throws Exception {
        int longest = Math.max(width, height);
        double scale = Math.min(DETECT_SIDE / (double) longest, Math.max(1, Math.min(2, 640.0 / longest)));
        int modelWidth = aligned(width * scale, 32);
        int modelHeight = aligned(height * scale, 32);
        int plane = modelWidth * modelHeight;
        float[] input = new float[3 * plane];
        double sampleWidth = width / (double) modelWidth, sampleHeight = height / (double) modelHeight;
        for (int y = 0; y < modelHeight; y++) {
            for (int x = 0; x < modelWidth; x++) {
                writeSample(input, plane, y * modelWidth + x, pixels, width, height,
                        (x + 0.5) * sampleWidth - 0.5, (y + 0.5) * sampleHeight - 0.5);
            }
        }
        try (OrtSession.SessionOptions options = options();
             OrtSession session = runtime.createSession(readModel(detector), options);
             OnnxTensor tensor = OnnxTensor.createTensor(runtime, FloatBuffer.wrap(input), new long[]{1, 3, modelHeight, modelWidth});
             OrtSession.Result result = session.run(Collections.singletonMap("x", tensor))) {
            OnnxTensor map = tensorResult(result, 4);
            long[] shape = ((TensorInfo) map.getInfo()).getShape();
            if (shape[0] != 1 || shape[1] != 1 || shape[2] != modelHeight || shape[3] != modelWidth) {
                throw new IOException("Detector tensor shape mismatch");
            }
            return PhotoTextBoxes.detect(map.getFloatBuffer(), modelWidth, modelHeight, width, height);
        }
    }

    private static int aligned(double value, int multiple) {
        return Math.max(multiple, (int) Math.round(value / multiple) * multiple);
    }

    private static Reading recognizeBox(OrtEnvironment runtime, OrtSession session, int[] pixels, int width,
                                        int height, PhotoTextBoxes.Box box, double angle, List<String> keys) throws Exception {
        int contentWidth = Math.max(8, Math.min(MAX_RECOGNIZE_WIDTH,
                (int) Math.ceil(RECOGNIZE_HEIGHT * box.width / box.height)));
        int modelWidth = Math.max(320, (contentWidth + 31) / 32 * 32);
        int plane = RECOGNIZE_HEIGHT * modelWidth;
        float[] input = new float[3 * plane];
        double cos = Math.cos(angle), sin = Math.sin(angle);
        for (int y = 0; y < RECOGNIZE_HEIGHT; y++) {
            double v = ((y + 0.5) / RECOGNIZE_HEIGHT - 0.5) * box.height;
            for (int x = 0; x < contentWidth; x++) {
                double u = ((x + 0.5) / contentWidth - 0.5) * box.width;
                writeSample(input, plane, y * modelWidth + x, pixels, width, height,
                        box.x + u * cos - v * sin, box.y + u * sin + v * cos);
            }
        }
        try (OnnxTensor tensor = OnnxTensor.createTensor(runtime, FloatBuffer.wrap(input), new long[]{1, 3, RECOGNIZE_HEIGHT, modelWidth});
             OrtSession.Result result = session.run(Collections.singletonMap("x", tensor))) {
            OnnxTensor output = tensorResult(result, 3);
            long[] shape = ((TensorInfo) output.getInfo()).getShape();
            if (shape[0] != 1 || shape[1] <= 0 || shape[1] > MAX_RECOGNIZE_WIDTH || shape[2] != keys.size()) {
                throw new IOException("Recognizer tensor shape mismatch");
            }
            return decode(output.getFloatBuffer(), (int) shape[1], keys, box, angle);
        }
    }

    private static OnnxTensor tensorResult(OrtSession.Result result, int expectedRank) throws IOException {
        if (result.size() != 1 || !(result.get(0) instanceof OnnxTensor)) throw new IOException("Unexpected OCR result");
        OnnxTensor tensor = (OnnxTensor) result.get(0);
        if (((TensorInfo) tensor.getInfo()).getShape().length != expectedRank) throw new IOException("Unexpected OCR rank");
        return tensor;
    }

    private static void writeSample(float[] tensor, int plane, int index, int[] pixels, int width, int height,
                                    double x, double y) {
        x = Math.max(0, Math.min(width - 1, x));
        y = Math.max(0, Math.min(height - 1, y));
        int left = (int) x, top = (int) y;
        int right = Math.min(left + 1, width - 1), bottom = Math.min(top + 1, height - 1);
        int a = pixels[top * width + left], b = pixels[top * width + right];
        int c = pixels[bottom * width + left], d = pixels[bottom * width + right];
        double dx = x - left, dy = y - top;
        for (int channel = 0; channel < 3; channel++) {
            int shift = 8 * channel;
            double upper = composite(a, shift) * (1 - dx) + composite(b, shift) * dx;
            double lower = composite(c, shift) * (1 - dx) + composite(d, shift) * dx;
            tensor[index + plane * channel] = (float) ((upper * (1 - dy) + lower * dy) / 127.5 - 1);
        }
    }

    private static int composite(int argb, int channel) {
        int alpha = argb >>> 24;
        int value = (argb >>> channel) & 255;
        return alpha == 255 ? value : 255 - ((255 - value) * alpha + 127) / 255;
    }

    private static Reading decode(FloatBuffer probabilities, int steps, List<String> keys,
                                  PhotoTextBoxes.Box box, double angle) {
        StringBuilder text = new StringBuilder();
        double confidence = 0;
        int previous = 0, characters = 0;
        for (int step = 0; step < steps; step++) {
            int best = 0, offset = step * keys.size();
            float score = probabilities.get(offset);
            for (int token = 1; token < keys.size(); token++) {
                float next = probabilities.get(offset + token);
                if (next > score) {
                    score = next;
                    best = token;
                }
            }
            if (best != 0 && best != previous) {
                text.append(keys.get(best));
                confidence += score;
                characters++;
            }
            previous = best;
        }
        String decoded = text.toString().replace('\u3000', ' ').trim();
        boolean hasText = decoded.codePoints().anyMatch(Character::isLetterOrDigit);
        return new Reading(box, angle, hasText ? decoded : "", hasText && characters > 0 ? confidence / characters : 0);
    }

    private static final class Reading {
        final PhotoTextBoxes.Box box;
        final double angle, confidence;
        final String text;
        double row, column;

        Reading(PhotoTextBoxes.Box box, double angle, String text, double confidence) {
            this.box = box;
            this.angle = angle;
            this.text = text;
            this.confidence = confidence;
        }
    }

    private static String arrange(List<Reading> readings) {
        if (readings.isEmpty()) return "";
        // Isolated punctuation can resemble one or two Latin/digit glyphs.
        // Keep short fragments in a legible document, but require at least one
        // Chinese character or three letters/digits in the document itself.
        int lettersAndDigits = 0;
        boolean hasChinese = false;
        for (Reading reading : readings) {
            for (int offset = 0; offset < reading.text.length();) {
                int point = reading.text.codePointAt(offset);
                offset += Character.charCount(point);
                if (Character.isLetterOrDigit(point)) lettersAndDigits++;
                if (Character.UnicodeScript.of(point) == Character.UnicodeScript.HAN) hasChinese = true;
            }
        }
        if (!hasChinese && lettersAndDigits < 3) return "";
        double vx = 0, vy = 0;
        for (Reading reading : readings) {
            if (reading.box.width < 1.30 * reading.box.height) continue;
            double weight = Math.min(300, reading.box.width) * reading.confidence;
            vx += weight * Math.cos(reading.angle);
            vy += weight * Math.sin(reading.angle);
        }
        double angle = Math.atan2(vy, vx), cos = Math.cos(angle), sin = Math.sin(angle);
        for (Reading reading : readings) {
            reading.row = reading.box.y * cos - reading.box.x * sin;
            reading.column = reading.box.x * cos + reading.box.y * sin;
        }
        readings.sort(Comparator.comparingDouble(reading -> reading.row));
        List<Reading> line = new ArrayList<>();
        StringBuilder text = new StringBuilder();
        for (Reading reading : readings) {
            if (!line.isEmpty()) {
                Reading anchor = line.get(0);
                if (reading.row - anchor.row > Math.min(anchor.box.height, reading.box.height) * 0.45) {
                    appendLine(text, line);
                    line.clear();
                }
            }
            line.add(reading);
        }
        appendLine(text, line);
        return text.length() <= MAX_TEXT_LENGTH ? text.toString() : "";
    }

    private static void appendLine(StringBuilder text, List<Reading> line) {
        line.sort(Comparator.comparingDouble(reading -> reading.column));
        if (text.length() > 0) text.append('\n');
        for (int i = 0; i < line.size(); i++) {
            if (i > 0) text.append(' ');
            text.append(line.get(i).text);
        }
    }
}
