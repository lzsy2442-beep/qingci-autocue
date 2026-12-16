package com.liteprompter.tablet;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.content.pm.PackageManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 轻词提词器 LitePrompter - 超轻量纯本地 Android 平板容器
 * 零联网权限、内置 HTTPS 本地虚拟源、主线程剪贴板桥接、防息屏、沉浸全屏与安全本地导出
 */
public class MainActivity extends Activity {

    private static final String VIRTUAL_HOST = "liteprompter.local";
    private static final String TRUSTED_ORIGIN_PREFIX = "https://" + VIRTUAL_HOST + "/";
    private static final String START_URL = TRUSTED_ORIGIN_PREFIX + "index.html";
    private static final String CSP_HEADER =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                    + "img-src 'self' data: blob:; object-src 'none'; base-uri 'none'";
    private static final int FILE_CHOOSER_REQ_CODE = 1001;

    private static final Set<String> ALLOWED_ASSETS = new HashSet<>();
    private static final Map<String, String> MIME_TYPES = new HashMap<>();

    static {
        ALLOWED_ASSETS.add("index.html");
        ALLOWED_ASSETS.add("manifest.webmanifest");
        ALLOWED_ASSETS.add("sw.js");
        ALLOWED_ASSETS.add("css/styles.css");
        ALLOWED_ASSETS.add("js/storage.js");
        ALLOWED_ASSETS.add("js/parser.js");
        ALLOWED_ASSETS.add("js/docx.js");
        ALLOWED_ASSETS.add("js/prompter.js");
        ALLOWED_ASSETS.add("js/app.js");
        ALLOWED_ASSETS.add("assets/icon.svg");
        ALLOWED_ASSETS.add("assets/icon-180.png");
        ALLOWED_ASSETS.add("assets/icon-192.png");
        ALLOWED_ASSETS.add("assets/icon-512.png");

        MIME_TYPES.put(".html", "text/html");
        MIME_TYPES.put(".css", "text/css");
        MIME_TYPES.put(".js", "application/javascript");
        MIME_TYPES.put(".webmanifest", "application/manifest+json");
        MIME_TYPES.put(".json", "application/json");
        MIME_TYPES.put(".svg", "image/svg+xml");
        MIME_TYPES.put(".png", "image/png");
    }

    private FrameLayout rootContainer;
    private WebView webView;
    private ClipboardManager clipboardManager;
    private ValueCallback<Uri[]> filePathCallback;
    private static final int MIC_REQUEST = 1002;
    private VoiceInput voiceInput;
    private boolean captureStarted;
    private boolean awaitingPermission;
    private volatile boolean isImmersiveFullscreen = false;
    private volatile boolean isLightSystemBars = false;
    private volatile boolean isActivityPaused = false;
    private volatile String currentTopUrl = START_URL;

    @Override
    @SuppressWarnings("deprecation")
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 在主线程预取 ClipboardManager，规避 Android 6-9 在 JavaBridge 子线程无 Looper 崩溃
        clipboardManager = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);

        rootContainer = new FrameLayout(this);
        rootContainer.setBackgroundColor(Color.parseColor("#0A0B0D"));
        setContentView(rootContainer);

        // 统一消费 SystemBars / Cutout / IME insets，避免与 adjustResize 产生软键盘双倍底部留白
        rootContainer.setOnApplyWindowInsetsListener((v, insets) -> {
            if (isImmersiveFullscreen) {
                v.setPadding(0, 0, 0, 0);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    return WindowInsets.CONSUMED;
                }
                return insets.consumeSystemWindowInsets();
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            } else {
                v.setPadding(
                        insets.getSystemWindowInsetLeft(),
                        insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(),
                        insets.getSystemWindowInsetBottom()
                );
                return insets.consumeSystemWindowInsets();
            }
        });

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0A0B0D"));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        rootContainer.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        setupWebView(webView);
        setupBackHandler();
        webView.loadUrl(START_URL);
    }

    private static boolean isTrustedUri(Uri uri) {
        return uri != null
                && "https".equalsIgnoreCase(uri.getScheme())
                && VIRTUAL_HOST.equalsIgnoreCase(uri.getHost());
    }

    private void setupWebView(WebView wv) {
        WebSettings settings = wv.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setTextZoom(100);

        wv.addJavascriptInterface(new NativeBridge(), "LitePrompterNative");

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                currentTopUrl = url != null ? url : "";
                stopVoiceInput();
                super.onPageStarted(view, url, favicon);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                currentTopUrl = url != null ? url : "";
                super.onPageFinished(view, url);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String method = request.getMethod();
                boolean allowedMethod = "GET".equalsIgnoreCase(method) || "HEAD".equalsIgnoreCase(method);
                if (!isTrustedUri(uri) || !allowedMethod) {
                    // 阻断一切非 HTTPS 本地域请求与非只读方法，确保 100% 纯本地运行
                    return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden",
                            null, new ByteArrayInputStream(new byte[0]));
                }

                String path = uri.getPath();
                if (path == null || path.isEmpty() || "/".equals(path)) {
                    path = "index.html";
                } else if (path.startsWith("/")) {
                    path = path.substring(1);
                }

                if (!ALLOWED_ASSETS.contains(path)) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                            null, new ByteArrayInputStream(new byte[0]));
                }

                try {
                    InputStream is = getAssets().open("www/" + path);
                    String mime = guessMime(path);
                    String encoding = (mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") || mime.contains("svg"))
                            ? "utf-8" : null;
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Cache-Control", "no-store");
                    headers.put("X-Content-Type-Options", "nosniff");
                    headers.put("X-Frame-Options", "DENY");
                    headers.put("Referrer-Policy", "no-referrer");
                    headers.put("Content-Security-Policy", CSP_HEADER);
                    return new WebResourceResponse(mime, encoding, 200, "OK", headers, is);
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                            null, new ByteArrayInputStream(new byte[0]));
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isTrustedUri(request.getUrl());
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback,
                                             FileChooserParams fileChooserParams) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;

                // 仅用 setType("*/*") 不再混传含 "*/*" 的 EXTRA_MIME_TYPES，避免部分平板 SAF 文件器过滤异常
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");

                try {
                    startActivityForResult(Intent.createChooser(intent, "选择本地提词稿或备份文件"), FILE_CHOOSER_REQ_CODE);
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }
        });
    }

    private void stopVoiceInput() {
        if (voiceInput != null) voiceInput.stop();
        voiceInput = null;
        captureStarted = false;
    }

    private void emitVoiceFrame(VoiceInput input, double level, double clarity) {
        runOnUiThread(() -> {
            if (input != voiceInput || webView == null || !START_URL.equals(currentTopUrl)) return;
            if (clarity < 0) stopVoiceInput();
            webView.evaluateJavascript("window.LitePrompter && window.LitePrompter.onVoiceFrame && "
                    + "window.LitePrompter.onVoiceFrame(" + input.id + ","
                    + level + "," + clarity + ")", null);
        });
    }

    private void permissionDenied() {
        if (voiceInput != null) emitVoiceFrame(voiceInput, 0, -1);
    }

    private void beginCapture() {
        if (voiceInput == null || captureStarted || awaitingPermission || isActivityPaused) return;
        if (!START_URL.equals(currentTopUrl) || isFinishing() || isDestroyed()) {
            stopVoiceInput();
            return;
        }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            permissionDenied();
            return;
        }
        captureStarted = true;
        voiceInput.start();
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != MIC_REQUEST) return;
        awaitingPermission = false;
        if (voiceInput == null) return;
        if (results.length != 1 || results[0] != PackageManager.PERMISSION_GRANTED) {
            permissionDenied();
        } else {
            beginCapture();
        }
    }

    private void setupBackHandler() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    new OnBackInvokedCallback() {
                        @Override
                        public void onBackInvoked() {
                            dispatchBackToWeb();
                        }
                    }
            );
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        dispatchBackToWeb();
    }

    private void dispatchBackToWeb() {
        if (webView == null) {
            finish();
            return;
        }
        webView.evaluateJavascript(
                "(function(){ return window.LitePrompter && window.LitePrompter.handleNativeBack ? window.LitePrompter.handleNativeBack() : true; })()",
                value -> {
                    if ("false".equals(value)) {
                        finish();
                    }
                }
        );
    }

    @Override
    protected void onPause() {
        isActivityPaused = true;
        if (!awaitingPermission) stopVoiceInput();
        if (webView != null) {
            final WebView targetWv = webView;
            // 先执行 JS 同步落盘回调，落盘完成后再暂停 WebView，防止 webView.onPause() 抢先挂起脚本执行
            targetWv.evaluateJavascript(
                    // 系统授权弹窗也会触发 onPause，等待用户响应时保留启动流程。
                    "window.LitePrompter && window.LitePrompter.flushForNativeLifecycle(false, " +
                            (!awaitingPermission) + ")",
                    value -> {
                        if (isActivityPaused && webView == targetWv) {
                            targetWv.onPause();
                        }
                    }
            );
        }
        super.onPause();
    }

    @Override
    protected void onStop() {
        if (isActivityPaused && webView != null) {
            if (!awaitingPermission) stopVoiceInput();
            webView.onPause();
        }
        super.onStop();
    }

    @Override
    protected void onResume() {
        isActivityPaused = false;
        super.onResume();
        if (webView != null) {
            webView.onResume();
            beginCapture();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQ_CODE && filePathCallback != null) {
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                Uri uri = data.getData();
                if (uri != null && "content".equals(uri.getScheme()) && START_URL.equals(currentTopUrl)) {
                    results = new Uri[]{uri};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        }
    }

    private static String guessMime(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        for (Map.Entry<String, String> entry : MIME_TYPES.entrySet()) {
            if (lower.endsWith(entry.getKey())) {
                return entry.getValue();
            }
        }
        return "application/octet-stream";
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarAppearance(boolean isLight) {
        isLightSystemBars = isLight;
        int bgColor = isLight ? Color.parseColor("#ECEAE4") : Color.parseColor("#0A0B0D");
        rootContainer.setBackgroundColor(bgColor);
        getWindow().setStatusBarColor(bgColor);
        getWindow().setNavigationBarColor(bgColor);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int appearance = isLight
                        ? (WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS)
                        : 0;
                controller.setSystemBarsAppearance(
                        appearance,
                        WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
                );
            }
        } else if (!isImmersiveFullscreen) {
            // Android 6-10 浅色主题补齐深色状态栏/导航栏图标，防止白底白字不可见
            View decor = getWindow().getDecorView();
            int flags = decor.getSystemUiVisibility();
            if (isLight) {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            } else {
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            }
            decor.setSystemUiVisibility(flags);
        }
    }

    @SuppressWarnings("deprecation")
    private void applyFullscreenMode(boolean enable) {
        isImmersiveFullscreen = enable;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                if (enable) {
                    controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                } else {
                    controller.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                }
            }
        } else {
            View decor = getWindow().getDecorView();
            if (enable) {
                decor.setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                );
            } else {
                decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                applySystemBarAppearance(isLightSystemBars);
            }
        }
        rootContainer.requestApplyInsets();
    }

    @Override
    protected void onDestroy() {
        stopVoiceInput();
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        if (webView != null) {
            webView.removeJavascriptInterface("LitePrompterNative");
            webView.stopLoading();
            if (rootContainer != null) {
                rootContainer.removeView(webView);
            }
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private static String sanitizeExportFilename(String rawName, String allowedExt) {
        String name = rawName == null ? "" : rawName.trim();
        // 仅取 basename，阻断路径穿越与非法字符
        int lastSlash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (lastSlash >= 0) {
            name = name.substring(lastSlash + 1);
        }
        name = name.replaceAll("[\\\\/:*?\"<>|\\x00-\\x1f]", "_").replaceAll("\\s+", " ").trim();
        // 去掉开头的点，杜绝 "." / ".." / 隐藏文件
        while (name.startsWith(".")) {
            name = name.substring(1).trim();
        }
        String lower = name.toLowerCase(Locale.ROOT);
        String base = name;
        String ext = allowedExt;
        if (lower.endsWith(".txt")) {
            base = name.substring(0, name.length() - 4);
            ext = ".txt";
        } else if (lower.endsWith(".md")) {
            base = name.substring(0, name.length() - 3);
            ext = ".md";
        } else if (lower.endsWith(".json")) {
            base = name.substring(0, name.length() - 5);
            ext = ".json";
        }
        // 若按 JSON MIME 导出则强制 .json；文本类强制 .txt 或 .md
        if (".json".equals(allowedExt)) {
            ext = ".json";
        } else if (!".txt".equals(ext) && !".md".equals(ext)) {
            ext = ".txt";
        }
        base = base.replaceAll("[.\\s]+$", "").trim();
        if (base.isEmpty()) base = "未命名提词稿";
        if (base.length() > 80) base = base.substring(0, 80).trim();
        return base + ext;
    }

    private static File resolveUniqueFile(File dir, String filename) {
        File candidate = new File(dir, filename);
        if (!candidate.exists()) return candidate;
        int dot = filename.lastIndexOf('.');
        String stem = dot > 0 ? filename.substring(0, dot) : filename;
        String ext = dot > 0 ? filename.substring(dot) : "";
        for (int i = 1; i <= 999; i++) {
            File alt = new File(dir, stem + " (" + i + ")" + ext);
            if (!alt.exists()) return alt;
        }
        return new File(dir, stem + "_" + System.currentTimeMillis() + ext);
    }

    private class NativeBridge {

        private boolean isCallerTrusted() {
            String url = currentTopUrl;
            return url != null && url.startsWith(TRUSTED_ORIGIN_PREFIX);
        }

        @JavascriptInterface
        public boolean isNativeApp() {
            return isCallerTrusted();
        }

        @JavascriptInterface
        public void startVoiceInput(int id) {
            if (!START_URL.equals(currentTopUrl) || id <= 0) return;
            runOnUiThread(() -> {
                if (isActivityPaused || isDestroyed() || !START_URL.equals(currentTopUrl)) return;
                MainActivity.this.stopVoiceInput();
                voiceInput = new VoiceInput(id, MainActivity.this::emitVoiceFrame);
                if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    beginCapture();
                } else if (!awaitingPermission) {
                    awaitingPermission = true;
                    try {
                        requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, MIC_REQUEST);
                    } catch (RuntimeException error) {
                        awaitingPermission = false;
                        permissionDenied();
                    }
                }
            });
        }

        @JavascriptInterface
        public void stopVoiceInput(int id) {
            if (!isCallerTrusted() || !START_URL.equals(currentTopUrl)) return;
            runOnUiThread(() -> {
                if (voiceInput != null && voiceInput.id == id) MainActivity.this.stopVoiceInput();
            });
        }

        @JavascriptInterface
        public String readClipboard() {
            if (!isCallerTrusted()) return "";
            AtomicReference<String> result = new AtomicReference<>("");
            CountDownLatch latch = new CountDownLatch(1);
            runOnUiThread(() -> {
                try {
                    ClipboardManager cm = clipboardManager != null
                            ? clipboardManager
                            : (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null && cm.hasPrimaryClip()) {
                        ClipData clip = cm.getPrimaryClip();
                        if (clip != null && clip.getItemCount() > 0) {
                            CharSequence text = clip.getItemAt(0).coerceToText(MainActivity.this);
                            if (text != null) result.set(text.toString());
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    latch.countDown();
                }
            });
            try {
                latch.await(1500, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            return result.get();
        }

        @JavascriptInterface
        public boolean writeClipboard(String text) {
            if (!isCallerTrusted()) return false;
            AtomicBoolean ok = new AtomicBoolean(false);
            CountDownLatch latch = new CountDownLatch(1);
            runOnUiThread(() -> {
                try {
                    ClipboardManager cm = clipboardManager != null
                            ? clipboardManager
                            : (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        ClipData clip = ClipData.newPlainText("LitePrompter", text != null ? text : "");
                        cm.setPrimaryClip(clip);
                        ok.set(true);
                    }
                } catch (Exception ignored) {
                } finally {
                    latch.countDown();
                }
            });
            try {
                latch.await(1500, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            return ok.get();
        }

        @JavascriptInterface
        public void setKeepScreenOn(boolean keepOn) {
            if (!isCallerTrusted()) return;
            runOnUiThread(() -> {
                if (keepOn) {
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }

        @JavascriptInterface
        public void setFullscreen(boolean enable) {
            if (!isCallerTrusted()) return;
            // 立即更新 volatile 状态，防止快速连点全屏按钮时 isFullscreen() 读到旧值
            isImmersiveFullscreen = enable;
            runOnUiThread(() -> applyFullscreenMode(enable));
        }

        @JavascriptInterface
        public boolean isFullscreen() {
            return isCallerTrusted() && isImmersiveFullscreen;
        }

        @JavascriptInterface
        public void setStatusBarTheme(boolean isLight) {
            if (!isCallerTrusted()) return;
            runOnUiThread(() -> applySystemBarAppearance(isLight));
        }

        @JavascriptInterface
        public String saveTextFile(String filename, String content, String mimeType) {
            if (!isCallerTrusted()) return "";
            // 严格 MIME 白名单：仅允许纯文本与 JSON，禁止写入 HTML/SVG/JS 等可执行内容
            String rawMime = (mimeType != null && !mimeType.isEmpty())
                    ? mimeType.split(";")[0].trim().toLowerCase(Locale.ROOT)
                    : "text/plain";
            boolean isJson = "application/json".equals(rawMime);
            String safeMime = isJson ? "application/json" : "text/plain";
            String safeName = sanitizeExportFilename(filename, isJson ? ".json" : ".txt");
            byte[] data = (content != null ? content : "").getBytes(StandardCharsets.UTF_8);

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LitePrompter");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) return "";
                    try (OutputStream out = resolver.openOutputStream(uri)) {
                        if (out == null) {
                            resolver.delete(uri, null, null);
                            return "";
                        }
                        out.write(data);
                        out.flush();
                    } catch (Exception writeErr) {
                        try {
                            resolver.delete(uri, null, null);
                        } catch (Exception ignored) {}
                        return "";
                    }

                    ContentValues publish = new ContentValues();
                    publish.put(MediaStore.Downloads.IS_PENDING, 0);
                    int updatedRows;
                    try {
                        updatedRows = resolver.update(uri, publish, null, null);
                    } catch (Exception publishErr) {
                        try {
                            resolver.delete(uri, null, null);
                        } catch (Exception ignored) {}
                        return "";
                    }
                    if (updatedRows <= 0) {
                        try {
                            resolver.delete(uri, null, null);
                        } catch (Exception ignored) {}
                        return "";
                    }

                    // 回查系统实际分配的文件名（若同名冲突可能被自动重命名为 xxx (1).txt）
                    String finalName = safeName;
                    try (Cursor c = resolver.query(uri, new String[]{MediaStore.Downloads.DISPLAY_NAME}, null, null, null)) {
                        if (c != null && c.moveToFirst()) {
                            String actual = c.getString(0);
                            if (actual != null && !actual.isEmpty()) finalName = actual;
                        }
                    } catch (Exception ignored) {}

                    return "Download/LitePrompter/" + finalName;
                } else {
                    File dir = getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
                    if (dir == null) dir = getFilesDir();
                    if (!dir.exists() && !dir.mkdirs()) return "";
                    // Android 9 及以下自动避让同名文件，绝不静默覆盖旧稿
                    File outFile = resolveUniqueFile(dir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(data);
                        fos.flush();
                    } catch (Exception writeErr) {
                        if (outFile.exists()) outFile.delete();
                        return "";
                    }
                    return outFile.getAbsolutePath();
                }
            } catch (Exception e) {
                return "";
            }
        }
    }
}
