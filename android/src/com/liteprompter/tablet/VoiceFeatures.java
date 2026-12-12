package com.liteprompter.tablet;

final class VoiceFeatures {
    // 32 ms 窗口下采样到 8 kHz，去掉直流偏移及低频震动。
    static double filter(short[] pcm, double[] frame) {
        int cursor = 0;
        double baseline = pcm[0] / 32768.0;
        double energy = 0;
        for (int i = 0; i < frame.length; i++) {
            int end = (i + 1) * pcm.length / frame.length;
            int length = end - cursor;
            double sum = 0;
            while (cursor < end) sum += pcm[cursor++];
            double value = sum / (length * 32768.0);
            baseline += 0.08 * (value - baseline);
            frame[i] = value - baseline;
            energy += frame[i] * frame[i];
        }
        return energy / frame.length;
    }

    // 归一化自相关，覆盖约 76–400 Hz 的基频。只用于区分浊音与非周期噪声。
    static double clarity(double[] frame) {
        // 与 BrowserVoice 一致，排除高频摩擦及短周期共振。
        double difference = 0;
        double energy = 0;
        for (int i = 0; i < frame.length; i++) {
            energy += frame[i] * frame[i];
            if (i > 0) {
                double delta = frame[i] - frame[i - 1];
                difference += delta * delta;
            }
        }
        if (difference > energy * 1.15) return 0;

        double best = 0;
        double shortPeak = 0;
        for (int lag = 4; lag <= 105; lag++) {
            double cross = 0;
            double power = 1e-10;
            for (int i = lag; i < frame.length; i++) {
                double a = frame[i], b = frame[i - lag];
                cross += a * b;
                power += a * a + b * b;
            }
            double correlation = 2 * cross / power;
            if (lag < 18) shortPeak = Math.max(shortPeak, correlation);
            if (lag >= 20) best = Math.max(best, correlation);
        }
        return shortPeak > 0.65 && shortPeak > best + 0.05 ? 0 : best;
    }
}
