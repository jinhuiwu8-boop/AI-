package cn.yunjiuzhang.billing;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Base64;
import cn.yunjiuzhang.billing.HoldSession.Error;
import cn.yunjiuzhang.billing.HoldSession.Take;

/** Serial worker. All samples stay here, and only a committed recording can leave the worker. */
final class HoldRecorder {
    interface Input {
        void start();
        int read(short[] samples);
        void release();
    }
    interface Platform {
        long now();
        void pause();
        Input open(int rate, boolean recognition);
        void started(Take take);
        void audio(Take take);
        void failure(Take take, Error error);
    }

    static final int RATE = 16000;
    static final int MAX_SAMPLES = RATE * 60;
    private static final int[] RATES = { RATE, 48000, 44100 };
    private final Platform platform;
    private final Take take;

    HoldRecorder(Platform platform, Take take) {
        this.platform = platform;
        this.take = take;
    }

    void run() {
        short[] samples = new short[2048];
        Wave wave = new Wave();
        try {
            Error failure = record(samples, wave);
            if (failure != null) { platform.failure(take, failure); return; }
            // Release the device before waiting for JS. Never infer a send from ACTION_UP.
            while (take.phase == Take.RELEASED && platform.now() - take.up < HoldSession.FINISH_MS) platform.pause();
            if (take.phase != Take.COMMITTED) { platform.failure(take, Error.CANCELLED); return; }
            Error rejected = wave.rejection();
            if (rejected != null) { platform.failure(take, rejected); return; }
            byte[] encoded = wave.encode();
            if (take.queue(encoded)) platform.audio(take);
        } catch (SecurityException denied) { platform.failure(take, Error.DENIED); }
        catch (RuntimeException unavailable) { platform.failure(take, Error.UNAVAILABLE); }
        finally {
            Arrays.fill(samples, (short) 0);
            wave.clear();
        }
    }

    private Error record(short[] samples, Wave wave) {
        for (int rate : RATES) {
            for (int mode = 0; mode < 2; mode++) {
                if (!take.fresh(platform.now())) return take.phase == Take.HELD ? Error.UNAVAILABLE : Error.SHORT;
                Input input = null;
                boolean received = false;
                try {
                    input = platform.open(rate, mode == 1);
                    if (input == null) continue;
                    if (!take.fresh(platform.now())) return take.phase == Take.HELD ? Error.RETRY : Error.SHORT;
                    input.start();
                    long lastRead = platform.now();
                    while (take.phase == Take.HELD) {
                        long now = platform.now();
                        if (now - take.down >= HoldSession.LIMIT_MS) return Error.LIMIT;
                        if (now - take.checked >= 1000) return Error.CANCELLED;
                        int count = input.read(samples);
                        if (take.phase != Take.HELD) break;
                        if (count < 0 || count > samples.length) break;
                        if (count == 0) {
                            if (now - lastRead >= (received ? 1000 : 225)) break;
                            platform.pause();
                            continue;
                        }
                        if (!received) { received = true; platform.started(take); }
                        lastRead = now;
                        if (!wave.append(samples, count, rate)) return Error.LIMIT;
                    }
                } catch (SecurityException denied) { throw denied; }
                catch (RuntimeException failed) {
                    // Only try another source before there is audio. Never splice partial takes.
                    if (received) return Error.UNAVAILABLE;
                } finally { if (input != null) input.release(); }
                if (take.phase != Take.HELD) return null;
                if (received) return Error.UNAVAILABLE;
            }
        }
        return Error.UNAVAILABLE;
    }

    /** Fractional box averaging at non-native input rates. Raw PCM never exceeds 1,920,000 bytes. */
    static final class Wave {
        private final byte[] data = new byte[44 + MAX_SAMPLES * 2];
        private int count, weight, sum, voiced, frameSum;
        private long frameSquares;

        boolean append(short[] samples, int length, int rate) {
            for (int i = 0; i < length; i++) {
                int remaining = RATE;
                while (remaining > 0) {
                    int span = Math.min(remaining, rate - weight);
                    sum += samples[i] * span;
                    remaining -= span;
                    weight += span;
                    if (weight < rate) break;
                    int sample = sum / rate;
                    weight = sum = 0;
                    if (count >= MAX_SAMPLES) return false;
                    data[44 + 2 * count] = (byte) sample;
                    data[45 + 2 * count] = (byte) (sample >> 8);
                    frameSum += sample;
                    frameSquares += (long) sample * sample;
                    // Require three 20 ms frames with useful AC energy. Flat/DC and isolated clicks fail.
                    if (++count % 320 == 0) {
                        if (frameSquares * 320 - (long) frameSum * frameSum >= 48L * 48 * 320 * 320) voiced++;
                        frameSquares = frameSum = 0;
                    }
                }
            }
            return true;
        }

        Error rejection() {
            if (count < RATE * 350 / 1000) return Error.SHORT;
            return voiced < 3 ? Error.SILENT : null;
        }

        byte[] encode() {
            int bytes = count * 2;
            ByteBuffer wav = ByteBuffer.wrap(data, 0, 44 + bytes).order(ByteOrder.LITTLE_ENDIAN);
            wav.putInt(0x46464952).putInt(bytes + 36).putInt(0x45564157).putInt(0x20746d66);
            wav.putInt(16).putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2);
            wav.putShort((short) 2).putShort((short) 16).putInt(0x61746164).putInt(bytes);
            wav.position(0);
            return Base64.getEncoder().encode(wav).array();
        }

        void clear() { Arrays.fill(data, (byte) 0); }
    }
}
