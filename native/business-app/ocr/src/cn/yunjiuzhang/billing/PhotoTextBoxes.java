package cn.yunjiuzhang.billing;

import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

/** Converts the detector probability map to expanded, oriented line crops. */
final class PhotoTextBoxes {
    private static final float PIXEL_THRESHOLD = 0.30f;
    private static final double BOX_THRESHOLD = 0.50;
    private static final int MAX_BOXES = 80;

    static final class Box {
        final double x, y, angle, width, height;

        Box(double x, double y, double angle, double width, double height) {
            this.x = x;
            this.y = y;
            this.angle = angle;
            this.width = width;
            this.height = height;
        }
    }

    private static final class Point {
        final double x, y;

        Point(double x, double y) {
            this.x = x;
            this.y = y;
        }
    }

    private PhotoTextBoxes() { }

    static List<Box> detect(FloatBuffer probabilities, int width, int height, int originalWidth, int originalHeight) {
        int size = width * height;
        byte[] visited = new byte[size];
        int[] queue = new int[size];
        int[] left = new int[height];
        int[] right = new int[height];
        Arrays.fill(right, -1);
        double scaleX = originalWidth / (double) width;
        double scaleY = originalHeight / (double) height;
        List<Box> boxes = new ArrayList<>();

        for (int start = 0; start < size; start++) {
            if (visited[start] != 0 || !(probabilities.get(start) >= PIXEL_THRESHOLD)) continue;
            visited[start] = 1;
            queue[0] = start;
            int head = 0, tail = 1, minY = height, maxY = -1;
            double score = 0;
            while (head < tail) {
                int current = queue[head++];
                int x = current % width;
                int y = current / width;
                if (right[y] < 0) left[y] = right[y] = x;
                else {
                    left[y] = Math.min(left[y], x);
                    right[y] = Math.max(right[y], x);
                }
                minY = Math.min(minY, y);
                maxY = Math.max(maxY, y);
                score += probabilities.get(current);
                for (int ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
                    for (int nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
                        int next = ny * width + nx;
                        if (visited[next] == 0 && probabilities.get(next) >= PIXEL_THRESHOLD) {
                            visited[next] = 1;
                            queue[tail++] = next;
                        }
                    }
                }
            }
            if (tail >= 8 && score / tail >= BOX_THRESHOLD && maxY > minY) {
                List<Point> extremes = new ArrayList<>();
                for (int y = minY; y <= maxY; y++) {
                    if (right[y] < 0) continue;
                    extremes.add(new Point((left[y] + 0.5) * scaleX - 0.5, (y + 0.5) * scaleY - 0.5));
                    if (right[y] > left[y]) {
                        extremes.add(new Point((right[y] + 0.5) * scaleX - 0.5, (y + 0.5) * scaleY - 0.5));
                    }
                }
                Box box = orientedBox(extremes, Math.min(scaleX, scaleY));
                if (box != null) {
                    if (boxes.size() == MAX_BOXES) return new ArrayList<>();
                    boxes.add(box);
                }
            }
            Arrays.fill(right, minY, maxY + 1, -1);
        }
        return boxes;
    }

    private static double cross(Point a, Point b, Point c) {
        return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    }

    private static List<Point> hull(List<Point> points) {
        points.sort(Comparator.comparingDouble((Point p) -> p.x).thenComparingDouble(p -> p.y));
        List<Point> result = new ArrayList<>();
        for (Point point : points) {
            while (result.size() >= 2 && cross(result.get(result.size() - 2), result.get(result.size() - 1), point) <= 0) {
                result.remove(result.size() - 1);
            }
            result.add(point);
        }
        int lower = result.size();
        for (int index = points.size() - 2; index >= 0; index--) {
            Point point = points.get(index);
            while (result.size() > lower && cross(result.get(result.size() - 2), result.get(result.size() - 1), point) <= 0) {
                result.remove(result.size() - 1);
            }
            result.add(point);
        }
        if (!result.isEmpty()) result.remove(result.size() - 1);
        return result;
    }

    private static Box orientedBox(List<Point> points, double detectionPixel) {
        List<Point> border = hull(points);
        if (border.size() < 3) return null;
        Box best = null;
        double bestArea = Double.POSITIVE_INFINITY;
        for (int index = 0; index < border.size(); index++) {
            Point a = border.get(index);
            Point b = border.get((index + 1) % border.size());
            double angle = Math.atan2(b.y - a.y, b.x - a.x);
            double cos = Math.cos(angle), sin = Math.sin(angle);
            double minX = Double.POSITIVE_INFINITY, minY = Double.POSITIVE_INFINITY;
            double maxX = Double.NEGATIVE_INFINITY, maxY = Double.NEGATIVE_INFINITY;
            for (Point point : border) {
                double u = point.x * cos + point.y * sin;
                double v = -point.x * sin + point.y * cos;
                minX = Math.min(minX, u);
                maxX = Math.max(maxX, u);
                minY = Math.min(minY, v);
                maxY = Math.max(maxY, v);
            }
            double width = maxX - minX, height = maxY - minY;
            double area = width * height;
            if (area >= bestArea || width + height == 0) continue;
            double midX = (minX + maxX) / 2, midY = (minY + maxY) / 2;
            // DB expansion is area/perimeter times an expansion factor.
            double padding = area * 1.60 / (2 * (width + height)) + detectionPixel / 2;
            if (height > 1.3 * width) {
                double swap = width;
                width = height;
                height = swap;
                angle += Math.PI / 2;
            }
            if (angle >= Math.PI / 2) angle -= Math.PI;
            if (angle >= Math.PI / 2) angle -= Math.PI;
            if (angle < -Math.PI / 2) angle += Math.PI;
            bestArea = area;
            best = new Box(midX * cos - midY * sin, midX * sin + midY * cos, angle,
                    width + 2 * padding, height + 2 * padding);
        }
        return best != null && Math.min(best.width, best.height) >= 5 * detectionPixel ? best : null;
    }
}
