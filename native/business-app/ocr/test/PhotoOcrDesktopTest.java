package cn.yunjiuzhang.billing;

import java.awt.Color;
import java.awt.Font;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.FloatBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import javax.imageio.ImageIO;

/** Real desktop ORT/PP-OCRv4 using only programmatically drawn, synthetic fixtures. */
public final class PhotoOcrDesktopTest {
    private static final String[] ORDER = {"好运便利店", "示例啤酒 500ml×24 两瓶", "示例饮料 一箱"};
    private static final StringBuilder RECEIPT = new StringBuilder();

    private static BufferedImage synthetic(int width, int height, String[] lines, double degrees) {
        BufferedImage result = new BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB);
        Graphics2D canvas = result.createGraphics();
        try {
            canvas.setColor(Color.WHITE);
            canvas.fillRect(0, 0, width, height);
            canvas.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
            canvas.setColor(new Color(25, 25, 22));
            Font font = new Font("Microsoft YaHei", Font.PLAIN, 47);
            for (String line : lines) if (font.canDisplayUpTo(line) != -1) throw new AssertionError("Fixture font missing Chinese glyphs");
            canvas.setFont(font);
            canvas.translate(width / 2.0, height / 2.0);
            canvas.rotate(Math.toRadians(degrees));
            for (int i = 0; i < lines.length; i++) canvas.drawString(lines[i], -278, -60 + i * 88);
        } finally {
            canvas.dispose();
        }
        return result;
    }

    private static String read(Path assets, BufferedImage image) throws Exception {
        int width = image.getWidth(), height = image.getHeight();
        int[] pixels = image.getRGB(0, 0, width, height, null, 0, width);
        try (InputStream det = Files.newInputStream(assets.resolve("det.onnx"));
             InputStream rec = Files.newInputStream(assets.resolve("rec.onnx"));
             InputStream keys = Files.newInputStream(assets.resolve("keys.txt"))) {
            return PhotoOcr.recognize(pixels, width, height, det, rec, keys);
        }
    }

    private static String compact(String text) {
        return text.replace(" ", "").replace('＊', '×').replace('*', '×');
    }

    private static void equal(Object expected, Object actual) {
        if (!expected.equals(actual)) throw new AssertionError("Expected <" + expected + ">, got <" + actual + ">");
    }

    private static void sample(Path assets, Path evidence, String name, BufferedImage image, String expected) throws Exception {
        ImageIO.write(image, "png", evidence.resolve(name + ".png").toFile());
        long started = System.nanoTime();
        String result = read(assets, image);
        Files.write(evidence.resolve(name + ".txt"), result.getBytes(StandardCharsets.UTF_8));
        log(String.format(java.util.Locale.ROOT, "%s %.1f ms <%s>%n", name, (System.nanoTime() - started) / 1e6,
                result.replace("\n", " / ")));
        equal(compact(expected), compact(result));
    }

    private static void log(String line) {
        RECEIPT.append(line);
        System.out.print(line);
    }

    private static void checkBoxBudget() {
        int width = 160, height = 160;
        FloatBuffer bitmap = FloatBuffer.allocate(width * height);
        for (int row = 0; row < 9; row++) {
            for (int column = 0; column < 9; column++) {
                for (int y = row * 15; y < row * 15 + 6; y++) {
                    for (int x = column * 15; x < column * 15 + 9; x++) bitmap.put(y * width + x, 0.95f);
                }
            }
        }
        equal(0, PhotoTextBoxes.detect(bitmap, width, height, width, height).size());
        log("81 confident boxes returned no partial result\n");
    }

    private static void checkInvalidInput(Path assets, BufferedImage photo) throws Exception {
        try {
            PhotoOcr.recognize(new int[1], 1921, 1, new ByteArrayInputStream(new byte[0]),
                    new ByteArrayInputStream(new byte[0]), new ByteArrayInputStream(new byte[0]));
            throw new AssertionError("Oversized input was accepted");
        } catch (IllegalArgumentException expected) {
            log("Input longer than 1920 pixels was rejected\n");
        }
        int width = photo.getWidth(), height = photo.getHeight();
        int[] pixels = photo.getRGB(0, 0, width, height, null, 0, width);
        try (InputStream det = Files.newInputStream(assets.resolve("det.onnx"));
             InputStream rec = Files.newInputStream(assets.resolve("rec.onnx"))) {
            try {
                PhotoOcr.recognize(pixels, width, height, det, rec, new ByteArrayInputStream(new byte[]{'a'}));
                throw new AssertionError("Invalid dictionary was accepted");
            } catch (IOException expected) {
                equal("Incomplete OCR dictionary", expected.getMessage());
                log("Truncated dictionary was rejected\n");
            }
        }
    }

    private static void accuracyLimit(Path assets, Path evidence) throws Exception {
        BufferedImage image = synthetic(1920, 1080, ORDER, -6);
        ImageIO.write(image, "png", evidence.resolve("ambiguous-glyph.png").toFile());
        String result = read(assets, image);
        Files.write(evidence.resolve("ambiguous-glyph.txt"), result.getBytes(StandardCharsets.UTF_8));
        log("1920-pixel small-font accuracy probe <" + result.replace("\n", " / ") + ">\n");
    }

    public static void main(String[] args) throws Exception {
        Path assets = Paths.get(args[0]), evidence = Paths.get(args[1]);
        Files.createDirectories(evidence);
        String expected = String.join("\n", ORDER);
        BufferedImage normal = synthetic(800, 440, ORDER, 0);
        sample(assets, evidence, "multiline", normal, expected);
        sample(assets, evidence, "slanted", synthetic(800, 560, ORDER, 11), expected);
        sample(assets, evidence, "rotated90", synthetic(600, 800, ORDER, 90), expected);
        String[] arabicQuantity = {ORDER[0], ORDER[1], "示例饮料 1箱"};
        sample(assets, evidence, "max-long-edge", synthetic(1920, 1080, arabicQuantity, -6), String.join("\n", arabicQuantity));
        sample(assets, evidence, "blank", synthetic(800, 440, new String[0], 0), "");
        sample(assets, evidence, "punctuation", synthetic(800, 440, new String[]{"  ?! ..."}, 0), "");
        checkBoxBudget();
        checkInvalidInput(assets, normal);
        accuracyLimit(assets, evidence);
        double[] milliseconds = new double[5];
        for (int i = 0; i < milliseconds.length; i++) {
            long started = System.nanoTime();
            String result = read(assets, normal);
            milliseconds[i] = (System.nanoTime() - started) / 1e6;
            equal(compact(expected), compact(result));
        }
        Arrays.sort(milliseconds);
        log(String.format(java.util.Locale.ROOT, "repeat %d min %.1f ms median %.1f ms max %.1f ms%n", milliseconds.length,
                milliseconds[0], milliseconds[milliseconds.length / 2], milliseconds[milliseconds.length - 1]));
        Files.write(evidence.resolve("result-utf8.txt"), RECEIPT.toString().getBytes(StandardCharsets.UTF_8));
    }
}
