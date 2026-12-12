package com.liteprompter.tablet;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.SystemClock;

import java.util.concurrent.Executor;
import java.util.concurrent.Executors;

/** 单次跟随会话。原始采样只留在采音线程，每 32 ms 输出音量和周期性。 */
final class VoiceInput implements Runnable {
    interface Listener {
        void onFrame(VoiceInput input, double level, double clarity);
    }

    // 跨 Activity 复用队列，旧会话释放 AudioRecord 后才会启动下一次采集。
    private static final Executor CAPTURE_QUEUE =
            Executors.newSingleThreadExecutor(task -> new Thread(task, "LitePrompterVoice"));
    private enum Result { STOPPED, UNSUPPORTED, NO_SIGNAL }

    final int id;
    private final Listener listener;
    private volatile boolean stopped;

    VoiceInput(int id, Listener listener) {
        this.id = id;
        this.listener = listener;
    }

    void start() {
        CAPTURE_QUEUE.execute(this);
    }

    void stop() {
        stopped = true;
    }

    @Override
    public void run() {
        try {
            boolean noSignal = false;
            for (int source : new int[]{MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC}) {
                for (int rate : new int[]{16000, 48000, 44100}) {
                    if (stopped) return;
                    try {
                        Result result = capture(source, rate);
                        if (result == Result.STOPPED) return;
                        if (result == Result.NO_SIGNAL) {
                            noSignal = true;
                            if (source == MediaRecorder.AudioSource.VOICE_RECOGNITION) break;
                        }
                    } catch (IllegalArgumentException | IllegalStateException unsupported) {
                        // 部分系统仅支持默认音源或硬件原生采样率。
                    }
                }
            }
            if (!stopped) listener.onFrame(this, 0, noSignal ? -4 : -2);
        } catch (SecurityException denied) {
            listener.onFrame(this, 0, -1);
        } catch (RuntimeException failure) {
            listener.onFrame(this, 0, -3);
        }
    }

    private Result capture(int source, int rate) {
        int channel = AudioFormat.CHANNEL_IN_MONO;
        int encoding = AudioFormat.ENCODING_PCM_16BIT;
        int minimum = AudioRecord.getMinBufferSize(rate, channel, encoding);
        if (minimum <= 0) return Result.UNSUPPORTED;
        short[] pcm = new short[rate * 32 / 1000];
        double[] frame = new double[256];
        AudioRecord mic = new AudioRecord(source, rate, channel, encoding, Math.max(minimum, pcm.length * 8));
        try {
            if (mic.getState() != AudioRecord.STATE_INITIALIZED || stopped) return Result.UNSUPPORTED;
            mic.startRecording();
            if (mic.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) return Result.UNSUPPORTED;
            int filled = 0;
            int silentFrames = 0;
            boolean receivedSignal = false;
            long lastRead = SystemClock.elapsedRealtime();
            while (!stopped) {
                int count = mic.read(pcm, filled, pcm.length - filled, AudioRecord.READ_NON_BLOCKING);
                if (count < 0 || SystemClock.elapsedRealtime() - lastRead > 1200) return Result.UNSUPPORTED;
                if (count == 0) {
                    SystemClock.sleep(8);
                    continue;
                }
                lastRead = SystemClock.elapsedRealtime();
                filled += count;
                if (filled != pcm.length) continue;
                filled = 0;
                double energy = VoiceFeatures.filter(pcm, frame);
                // 启动时每档最多等待 32 个全零帧。正常采集后的停顿仍交给页面处理。
                if (!receivedSignal && energy == 0) {
                    if (++silentFrames >= 32) return Result.NO_SIGNAL;
                    continue;
                }
                receivedSignal = true;
                listener.onFrame(this, 10 * Math.log10(energy + 1e-10), VoiceFeatures.clarity(frame));
            }
            return Result.STOPPED;
        } finally {
            mic.release();
        }
    }
}
