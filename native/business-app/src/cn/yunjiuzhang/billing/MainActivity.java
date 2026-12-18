package cn.yunjiuzhang.billing;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Message;
import android.webkit.ClientCertRequest;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.view.ViewGroup;
import android.view.View;
import android.view.Gravity;
import android.view.WindowInsets;
import android.widget.ScrollView;
import java.io.ByteArrayInputStream;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** First-device claim and a scoped message port. No JavaScript object or browser password access. */
public final class MainActivity extends Activity {
    private static final boolean HOLD = BuildConfig.NATIVE_HOLD && BuildConfig.INTEGRATED_TRIAL
            && BuildConfig.MICROPHONE_CAPTURE && BuildConfig.FIRST_DEVICE_ACCESS;
    private static final int HOLD_PERMISSION_REQUEST = 0x5945;
    private static final String HOLD_AWAITING = "w45.hold.awaitingSystem";
    private HoldChannel hold;
    private PhotoCapture photos;
    private long photoDocument;
    private ExecutorService holdWorker;
    private boolean resumed, askingHold, deniedHold;
    private static final int MICROPHONE_PERMISSION_REQUEST = 0x5935;
    private static final String MICROPHONE_AWAITING = "w35.microphone.awaitingSystem";
    private static final String MEDIA_PAGEHIDE = "window.dispatchEvent(new Event('pagehide'));";
    private static final String MEDIA_PAGESHOW = "window.dispatchEvent(new Event('pageshow'));";
    private OriginPolicy origin;
    private WebView workbench;
    private FirstDeviceClient accessClient;
    private ExecutorService accessWorker;
    private AlbumHttpSource albumSource;
    private AlbumSave albumSave;
    private TextView albumStatus;
    private volatile boolean albumPageReady;
    private volatile boolean albumPageFailed;
    private MicrophonePolicy microphone;
    private boolean microphoneForeground;
    private volatile long microphonePageGeneration;
    private String microphoneLastUrl;
    private String requestId;
    private String approvalUrl;
    private boolean busy;
    private volatile boolean claimedSession;
    private volatile boolean destroyed;
    private volatile long generation;

    @Override public void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        // Intent URLs, extras and saved state never supply a business origin or auth result.
        try {
            origin = OriginPolicy.fromBuildOrigin(BuildConfig.SERVICE_ORIGIN);
        } catch (IllegalArgumentException invalid) {
            origin = OriginPolicy.fromBuildOrigin("");
        }
        microphone = new MicrophonePolicy(origin, this::microphoneState, new MicrophonePolicy.Platform() {
            @Override public boolean hasAudioPermission() {
                return checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
            }
            @Override public void requestAudioPermission() {
                requestPermissions(new String[] { android.Manifest.permission.RECORD_AUDIO }, MICROPHONE_PERMISSION_REQUEST);
            }
        });
        microphone.restoreAwaitingSystemResult(savedState != null && savedState.getBoolean(MICROPHONE_AWAITING, false));
        if (HOLD) {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                getWindow().setDecorFitsSystemWindows(false);
                if (android.os.Build.VERSION.SDK_INT < 35) {
                    getWindow().setStatusBarColor(android.graphics.Color.TRANSPARENT);
                    getWindow().setNavigationBarColor(android.graphics.Color.TRANSPARENT);
                }
            }
            askingHold = savedState != null && savedState.getBoolean(HOLD_AWAITING, false);
            holdWorker = new java.util.concurrent.ThreadPoolExecutor(0, 1, 10,
                    java.util.concurrent.TimeUnit.SECONDS, new java.util.concurrent.SynchronousQueue<Runnable>());
            if (PhotoImage.available(getAssets())) {
                photos = new PhotoCapture(this, origin, this::photoState, message -> hold != null && hold.deliver(message));
            }
        }
        if (BuildConfig.FIRST_DEVICE_ACCESS && origin.isConfigured()) {
            accessClient = new FirstDeviceClient(origin);
            accessWorker = Executors.newSingleThreadExecutor();
            albumSource = new AlbumHttpSource(origin);
            albumSave = new AlbumSave(albumSource, new AlbumMediaStore(getContentResolver()));
            showAccess("尚未申请手机授权。请开始申请，再在浏览器中用原账号确认。", false);
        } else showPreparation();
    }

    private void showPreparation() {
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        page.setPadding(padding, padding, padding, padding);
        addText(page, "云酒账·店内打单", 24);
        addText(page, "内部联调候选 · " + BuildConfig.VERSION_NAME, 16);
        addText(page, origin.isConfigured() ? "状态：业务授权尚未接入" : "状态：未配置业务站点", 20);
        addText(page, origin.isConfigured()
                ? "构建目标：" + origin.normalizedOrigin()
                : "本包未预设服务器地址。", 16);
        addText(page, "当前仅显示本机准备页面，不发起业务请求，不保存订单。"
                + "正式登录、换机恢复、录音和相册保存按业务版本开放。", 16);
        Button refresh = new Button(this);
        refresh.setText("重新检查本机配置");
        refresh.setOnClickListener(view -> showPreparation());
        page.addView(refresh);
        Button open = new Button(this);
        open.setText("打开工作台（授权尚未接入）");
        open.setEnabled(origin.isConfigured() && BusinessAccess.canOpenWorkbench());
        open.setOnClickListener(view -> openAuthorizedWorkbench());
        page.addView(open);
        setContentView(page);
    }

    private void addText(LinearLayout parent, String text, int size) {
        TextView label = new TextView(this);
        label.setText(text);
        label.setTextSize(size);
        label.setPadding(0, 0, 0, 20);
        parent.addView(label);
    }

    private boolean firstDeviceEnabled() { return BuildConfig.FIRST_DEVICE_ACCESS && origin.isConfigured(); }

    private void showInsetPage(View root) {
        if (HOLD && android.os.Build.VERSION.SDK_INT >= 30) {
            root.setBackgroundColor(0xffffffff);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
        // The decor view is not created until setContentView. On API 35 accessing
        // PhoneWindow.getInsetsController() earlier can throw before the first frame.
        if (HOLD && android.os.Build.VERSION.SDK_INT >= 30) {
            android.view.WindowInsetsController bars = getWindow().getInsetsController();
            int light = android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            if (bars != null) bars.setSystemBarsAppearance(light, light);
        }
        root.requestApplyInsets();
    }

    private void showAccess(String message, boolean error) {
        if (destroyed || !firstDeviceEnabled()) return;
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        page.setPadding(padding, padding, padding, padding);
        addText(page, "云酒账·店内打单", 24);
        addText(page, (HOLD ? "试点手机授权 · " : "合成联调手机授权 · ") + BuildConfig.VERSION_NAME, 16);
        addText(page, "服务：" + origin.normalizedOrigin(), 16);
        TextView status = new TextView(this);
        status.setText(message);
        status.setTextSize(18);
        status.setTextColor(error ? 0xffa02020 : 0xff202020);
        page.addView(status);
        addText(page, HOLD ? "仅在系统浏览器的原登录页输入账号和密码。"
                : "账号和密码只在系统浏览器的原登录页面输入。此页不接收密码、验证码或浏览器登录内容。", 16);
        Button start = new Button(this);
        start.setText(busy ? "正在核验…" : requestId == null ? "开始申请手机授权" : "重新申请");
        start.setEnabled(!busy);
        start.setOnClickListener(view -> beginChallenge());
        page.addView(start);
        if (approvalUrl != null) {
            addText(page, "请在旧站核对本次申请编号：" + requestId, 16);
            Button browser = new Button(this);
            browser.setText("在系统浏览器确认授权");
            browser.setEnabled(!busy);
            browser.setOnClickListener(view -> openApprovalInBrowser());
            page.addView(browser);
        }
        if (requestId != null) {
            Button claim = new Button(this);
            claim.setText("已在浏览器确认，继续核验");
            claim.setEnabled(!busy);
            claim.setOnClickListener(view -> claimSession());
            page.addView(claim);
        }
        if (HOLD) {
            ScrollView scroll = new ScrollView(this);
            scroll.addView(page);
            showInsetPage(scroll);
            return;
        }
        addText(page, "服务器核验成功后才打开合成测试工作台。本轮支持电子单及原生相册保存；"
                + (BuildConfig.MICROPHONE_CAPTURE ? "开单页可按系统授权录音，真实识别接通状态以工作台为准。" : "本包未启用麦克风。")
                + "换机和手机号恢复仍待接线。", 15);
        setContentView(page);
    }

    private boolean current(long operation) { return !destroyed && operation == generation; }

    private void beginChallenge() {
        if (!firstDeviceEnabled() || busy || destroyed) return;
        invalidateMicrophone();
        cancelAlbum();
        final long operation = ++generation;
        busy = true;
        claimedSession = false;
        requestId = null;
        approvalUrl = null;
        showAccess("正在申请并核验此手机的安全密钥…", false);
        accessWorker.execute(() -> {
            try {
                FirstDeviceClient.Challenge challenge = accessClient.challenge();
                runOnUiThread(() -> {
                    if (!current(operation)) return;
                    requestId = challenge.requestId;
                    approvalUrl = challenge.approvalUrl;
                    busy = false;
                    if (approvalUrl == null) claimSession();
                    else showAccess("申请已准备。请在系统浏览器中确认授权，再返回此页继续。", false);
                });
            } catch (FirstDeviceClient.Failure failure) { accessFailure(operation, failure); }
        });
    }

    private void openApprovalInBrowser() {
        if (busy || requestId == null || approvalUrl == null || !firstDeviceEnabled()) return;
        try {
            String approved = FirstDeviceProtocol.approvalUrl(requestId, approvalUrl);
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(approved));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException missing) {
            showAccess("手机没有可打开此页面的系统浏览器，请反馈后继续。", true);
        } catch (RuntimeException invalid) {
            approvalUrl = null;
            requestId = null;
            showAccess("授权页面地址未通过核验，请重新申请。", true);
        }
    }

    private void claimSession() {
        if (!firstDeviceEnabled() || busy || destroyed || requestId == null) return;
        invalidateMicrophone();
        final String id = requestId;
        final long operation = ++generation;
        busy = true;
        showAccess("正在由服务器核验手机签名…", false);
        accessWorker.execute(() -> {
            try {
                String cookie = accessClient.claim(id);
                runOnUiThread(() -> {
                    if (!current(operation)) return;
                    try {
                        CookieManager manager = CookieManager.getInstance();
                        manager.setAcceptCookie(true);
                        manager.setCookie(origin.normalizedOrigin() + "/", cookie, accepted -> {
                            if (!current(operation)) return;
                            busy = false;
                            if (!Boolean.TRUE.equals(accepted)) {
                                requestId = null; approvalUrl = null;
                                showAccess("会话未能保存到手机工作台，请重新核验。", true);
                                return;
                            }
                            try {
                                manager.flush();
                                claimedSession = true;
                                requestId = null; approvalUrl = null;
                                openAuthorizedWorkbench();
                            } catch (RuntimeException unavailable) {
                                claimedSession = false;
                                requestId = null; approvalUrl = null;
                                showAccess("手机工作台未能完成会话接线，请重新核验或反馈。", true);
                            }
                        });
                    } catch (RuntimeException unavailable) {
                        busy = false;
                        requestId = null; approvalUrl = null;
                        showAccess("手机工作台组件未能接收会话，请反馈后重试。", true);
                    }
                });
            } catch (FirstDeviceClient.Failure failure) { accessFailure(operation, failure); }
        });
    }

    private void accessFailure(long operation, FirstDeviceClient.Failure failure) {
        runOnUiThread(() -> {
            if (!current(operation)) return;
            busy = false;
            claimedSession = false;
            invalidateMicrophone();
            cancelAlbum();
            if (failure.startNewChallenge) { requestId = null; approvalUrl = null; }
            showAccess(failure.userMessage(), true);
        });
    }

    private boolean allowedRequest(String url, String method) {
        if (AlbumPolicy.isReserved(url)) return false;
        return BusinessAccess.canRequest(BuildConfig.FIRST_DEVICE_ACCESS, claimedSession, BuildConfig.INTEGRATED_TRIAL, origin, url, method);
    }

    private MicrophonePolicy.State microphoneState() {
        String top = null;
        boolean sessionPresent = false;
        try {
            if (workbench != null) top = workbench.getUrl();
            if (claimedSession && firstDeviceEnabled()) sessionPresent = AlbumPolicy.sessionCookie(
                    CookieManager.getInstance().getCookie(origin.normalizedOrigin() + "/")) != null;
        } catch (RuntimeException unavailable) { /* Closed view or unavailable cookie store. */ }
        return new MicrophonePolicy.State(BuildConfig.MICROPHONE_CAPTURE && firstDeviceEnabled() && !destroyed,
                claimedSession && sessionPresent, microphoneForeground && !destroyed, albumPageReady && !albumPageFailed,
                top, generation, microphonePageGeneration);
    }

    private void requestMicrophone(PermissionRequest request) {
        // In the hold build Chromium cannot acquire a parallel stream without a touch ticket.
        if (HOLD || microphone == null) { request.deny(); return; }
        microphone.request(new MicrophonePolicy.Request() {
            public Object identity() { return request; }
            public String origin() { return request.getOrigin() == null ? null : request.getOrigin().toString(); }
            public String[] resources() { return request.getResources(); }
            public void grantAudio() {
                try { request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE }); }
                catch (RuntimeException unavailable) { mediaPagehide(); throw unavailable; }
            }
            public void deny() { request.deny(); }
        });
    }

    private void mediaPagehide() {
        if (workbench == null) return;
        // A constant cleanup event only: no URL/data interpolation and no JS interface.
        try { workbench.evaluateJavascript(MEDIA_PAGEHIDE, null); } catch (RuntimeException unavailable) { /* View is leaving. */ }
    }

    private void mediaPageshow() {
        if (workbench == null) return;
        try { workbench.evaluateJavascript(MEDIA_PAGESHOW, null); } catch (RuntimeException unavailable) { /* Closed view. */ }
    }

    private void invalidateMicrophone() {
        // Navigation, claim changes and failed loads invalidate both capabilities. onStop only
        // rotates the microphone generation, since the system camera can hide this document.
        ++photoDocument;
        if (photos != null) photos.session.invalidate();
        disconnectHold();
        boolean cleanup = microphone != null && microphone.invalidate();
        // Chromium can reuse an origin grant without another PermissionRequest.
        // Stop that stream as well when this native-owned view loses authorization or its page.
        if (cleanup || microphoneCleanupPage()) mediaPagehide();
    }

    private MicrophonePolicy.State holdState() {
        if (!HOLD || !resumed || !hasWindowFocus() || workbench == null || !workbench.isShown()
                || !workbench.hasWindowFocus() || !workbench.isAttachedToWindow()) return null;
        MicrophonePolicy.State state = microphoneState();
        return state.topUrl != null && state.topUrl.equals(microphoneLastUrl) ? state : null;
    }

    private MicrophonePolicy.State photoState() {
        MicrophonePolicy.State state = holdState();
        return state == null ? null : new MicrophonePolicy.State(state.enabled, state.authorized,
                state.foreground, state.loaded, state.topUrl, state.authorization, photoDocument);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent ignored) {
        // Only our retained EXTRA_OUTPUT is a valid source. Do not follow data, extras or ClipData.
        if (photos != null && requestCode >= 0x6000 && requestCode <= 0xfffe) {
            photos.result(requestCode, resultCode);
            return;
        }
        super.onActivityResult(requestCode, resultCode, ignored);
    }

    private HoldSession.Error askHoldPermission() {
        if (askingHold || microphone.awaitingSystemResult()) return HoldSession.Error.BUSY;
        if (deniedHold && !shouldShowRequestPermissionRationale(android.Manifest.permission.RECORD_AUDIO))
            return HoldSession.Error.DENIED;
        askingHold = true;
        try {
            requestPermissions(new String[] { android.Manifest.permission.RECORD_AUDIO }, HOLD_PERMISSION_REQUEST);
            return HoldSession.Error.RETRY;
        } catch (RuntimeException unavailable) {
            askingHold = false;
            return HoldSession.Error.UNAVAILABLE;
        }
    }

    private void disconnectHold() {
        if (hold != null) { hold.close(); hold = null; }
    }

    private void scheduleHoldRefresh() {
        if (!HOLD || destroyed || workbench == null) return;
        // Some WebViews report history/focus just before getUrl()/isShown() catch up.
        // Each retry rechecks the live binding, never the earlier URL, permission or touch.
        workbench.post(this::refreshHold);
        workbench.postDelayed(this::refreshHold, 150);
        workbench.postDelayed(this::refreshHold, 600);
    }

    private void refreshHold() {
        if (!HOLD) return;
        if (hold != null && hold.connected()) return;
        disconnectHold();
        MicrophonePolicy.State binding = holdState();
        if (askingHold || !HoldSession.allowed(origin, binding)) return;
        hold = new HoldChannel(this, workbench, origin, this::holdState, binding, this::askHoldPermission,
                holdWorker, photos == null ? null : photos.session);
        hold.connect();
    }

    private boolean microphoneCleanupPage() {
        try {
            return workbench != null && MicrophonePolicy.cleanupPage(origin,
                    BuildConfig.MICROPHONE_CAPTURE && firstDeviceEnabled(), workbench.getUrl());
        } catch (RuntimeException unavailable) { return false; }
    }

    private void cancelAlbum() {
        albumPageReady = false;
        if (albumSave != null) albumSave.cancel();
        if (albumSource != null) albumSource.cancel();
    }

    private void albumMessage(String message) {
        if (!destroyed && albumStatus != null) albumStatus.setText(message);
    }

    private void saveAlbum(WebView view, WebResourceRequest request) {
        AlbumPolicy.Document document = AlbumPolicy.accept(origin, view.getUrl(), request.getUrl().toString(),
                request.getMethod(), request.isForMainFrame(), request.hasGesture(), request.isRedirect(),
                firstDeviceEnabled() && claimedSession && albumPageReady && !destroyed);
        if (document == null) { albumMessage("相册保存请求未通过核验，请在工作台点击保存。"); return; }
        final String cookie = AlbumPolicy.sessionCookie(CookieManager.getInstance().getCookie(origin.normalizedOrigin() + "/"));
        if (cookie == null) { recheckAccess("会话已失效，请重新核验后再保存图片。"); return; }
        final long ticket = albumSave.begin();
        if (ticket < 0) { albumMessage("正在保存上一张图片，请稍候。"); return; }
        final long authorization = generation;
        albumMessage("正在核验并保存图片…");
        accessWorker.execute(() -> {
            try {
                albumSave.save(ticket, document, cookie, () -> !destroyed && claimedSession && albumPageReady
                        && authorization == generation && cookie.equals(AlbumPolicy.sessionCookie(
                                CookieManager.getInstance().getCookie(origin.normalizedOrigin() + "/"))));
                runOnUiThread(() -> {
                    if (!current(authorization) || !claimedSession || !albumPageReady || !albumSave.latest(ticket)) return;
                    albumMessage("已保存到相册 · Pictures/云酒账");
                });
            } catch (AlbumSave.Failure failure) {
                runOnUiThread(() -> {
                    if (!current(authorization) || !claimedSession || !albumSave.latest(ticket)) return;
                    if ("AUTH_REQUIRED".equals(failure.code)) {
                        recheckAccess("会话已失效或手机权限被拒绝，请重新核验后再保存图片。");
                    } else if ("CLEANUP_FAILED".equals(failure.code)) {
                        albumMessage("保存未完成，未完成图片清理失败；请反馈，尚未确认保存成功。");
                    } else if ("CANCELLED".equals(failure.code)) {
                        albumMessage("保存已取消，请在授权工作台重新操作。");
                    } else {
                        albumMessage("图片未保存成功，请检查网络或相册空间后重试。");
                    }
                });
            }
        });
    }

    private void recheckAccess(String message) {
        if (!firstDeviceEnabled() || destroyed) return;
        invalidateMicrophone();
        cancelAlbum();
        ++generation;
        claimedSession = false;
        busy = false;
        requestId = null; approvalUrl = null;
        if (workbench != null) workbench.stopLoading();
        CookieManager.getInstance().setCookie(origin.normalizedOrigin() + "/",
                "__Host-billing_app=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0");
        showAccess(message, true);
    }

    private void openAuthorizedWorkbench() {
        if (!BusinessAccess.canOpenWorkbench(BuildConfig.FIRST_DEVICE_ACCESS, origin, claimedSession)) return;
        if (workbench != null) {
            attachWorkbench();
            workbench.loadUrl(origin.entryUrl());
            return;
        }
        workbench = new WebView(this);
        WebView.setWebContentsDebuggingEnabled(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(workbench, false);
        WebSettings settings = workbench.getSettings();
        settings.setUserAgentString(settings.getUserAgentString() + " " + AlbumPolicy.UA_TOKEN
                + (BuildConfig.MICROPHONE_CAPTURE ? " " + MicrophonePolicy.UA_TOKEN : "")
                + (BuildConfig.INTEGRATED_TRIAL ? " " + BusinessAccess.INTEGRATED_UA_TOKEN : "")
                + (HOLD ? " " + HoldSession.TOKEN : "")
                + (photos != null ? " " + PhotoSession.TOKEN : ""));
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setGeolocationEnabled(false);
        settings.setSafeBrowsingEnabled(true);
        workbench.setDownloadListener((url, agent, disposition, mime, length) -> { });
        workbench.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) {
                final long authorization = generation;
                final long page = microphonePageGeneration;
                runOnUiThread(() -> {
                    if (authorization != generation || page != microphonePageGeneration) {
                        try { request.deny(); } catch (RuntimeException cancelled) { /* Already released. */ }
                    } else requestMicrophone(request);
                });
            }
            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                runOnUiThread(() -> { if (microphone != null) microphone.cancelled(request); });
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<android.net.Uri[]> callback,
                    FileChooserParams parameters) {
                callback.onReceiveValue(null);
                return true;
            }
            @Override public boolean onCreateWindow(WebView view, boolean dialog, boolean gesture,
                    Message result) { return false; }
        });
        workbench.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (AlbumPolicy.isReserved(request.getUrl().toString())) {
                    saveAlbum(view, request);
                    return true;
                }
                return !request.isForMainFrame() || !allowedRequest(request.getUrl().toString(), request.getMethod());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                // Legacy overload has no trustworthy gesture/frame/redirect metadata.
                if (AlbumPolicy.isReserved(url)) return true;
                return !allowedRequest(url, "GET");
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                ++microphonePageGeneration;
                microphoneLastUrl = url;
                invalidateMicrophone();
                cancelAlbum();
                albumPageFailed = false;
                if (AlbumPolicy.isReserved(url)) view.stopLoading();
            }
            @Override public void onPageFinished(WebView view, String url) {
                try {
                    java.net.URI parsed = new java.net.URI(url);
                    albumPageReady = !destroyed && !albumPageFailed && claimedSession && url.equals(view.getUrl()) && origin.allowsNavigation(url)
                            && "/mobile".equals(parsed.getRawPath()) && parsed.getRawQuery() == null;
                } catch (Exception invalid) { albumPageReady = false; }
                scheduleHoldRefresh();
            }
            @Override public void doUpdateVisitedHistory(WebView view, String url, boolean reload) {
                // Includes same-document hash/history changes, which need not call onPageStarted.
                if (reload || microphoneLastUrl == null || !microphoneLastUrl.equals(url)) {
                    ++microphonePageGeneration;
                    microphoneLastUrl = url;
                    invalidateMicrophone();
                    if (!reload) scheduleHoldRefresh();
                }
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (!allowedRequest(request.getUrl().toString(), request.getMethod())) {
                    return new WebResourceResponse("text/plain", "UTF-8", 403, "Business access unavailable",
                            Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
                }
                return null;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
                if (!allowedRequest(url, "GET")) return new WebResourceResponse("text/plain", "UTF-8", 403,
                        "Business access unavailable", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
                return null;
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) { albumPageFailed = true; invalidateMicrophone(); cancelAlbum(); }
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame()) { albumPageFailed = true; invalidateMicrophone(); cancelAlbum(); }
                if ((response.getStatusCode() == 401 || response.getStatusCode() == 403)
                        && origin.allowsNavigation(request.getUrl().toString())
                        && request.getUrl().getPath() != null && request.getUrl().getPath().startsWith("/api/")) {
                    runOnUiThread(() -> { if (claimedSession) recheckAccess("会话已失效或手机权限被拒绝，请重新核验授权。"); });
                }
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                albumPageFailed = true;
                invalidateMicrophone();
                cancelAlbum();
                handler.cancel();
            }
            @Override public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler,
                    String host, String realm) { handler.cancel(); }
            @Override public void onReceivedClientCertRequest(WebView view, ClientCertRequest request) {
                request.cancel();
            }
            @Override public void onFormResubmission(WebView view, Message noResend, Message resend) {
                noResend.sendToTarget();
            }
        });
        attachWorkbench();
        workbench.loadUrl(origin.entryUrl());
    }

    private void attachWorkbench() {
        if (workbench.getParent() instanceof ViewGroup) ((ViewGroup) workbench.getParent()).removeView(workbench);
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        Button recheck = new Button(this);
        recheck.setOnClickListener(view -> recheckAccess("请重新申请，由服务器核验本机的当前权限。"));
        albumStatus = new TextView(this);
        if (HOLD) {
            LinearLayout bar = new LinearLayout(this);
            bar.setGravity(Gravity.CENTER_VERTICAL);
            int padding = Math.round(12 * getResources().getDisplayMetrics().density);
            bar.setPadding(padding, 0, padding / 2, 0);
            albumStatus.setText("合成试点 · 已核验");
            albumStatus.setTextSize(14);
            albumStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            bar.addView(albumStatus, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            recheck.setText("重新核验");
            recheck.setContentDescription("重新核验手机授权");
            recheck.setTextSize(14);
            bar.addView(recheck);
            page.addView(bar);
        } else {
            addText(page, BuildConfig.INTEGRATED_TRIAL ? "整版联调 · 合成样例" : "合成联调 · 仅电子开单", 15);
            recheck.setText("重新核验手机授权");
            page.addView(recheck);
            albumStatus.setText("图片保存结果将显示在这里。");
            albumStatus.setTextSize(15);
            page.addView(albumStatus);
        }
        page.addView(workbench, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        showInsetPage(page);
    }

    @Override protected void onDestroy() {
        destroyed = true;
        if (photos != null) photos.session.invalidate();
        disconnectHold();
        if (holdWorker != null) holdWorker.shutdownNow();
        microphoneForeground = false;
        boolean cleanup = microphone != null && microphone.close();
        if (cleanup || microphoneCleanupPage()) mediaPagehide();
        cancelAlbum();
        ++generation;
        claimedSession = false;
        if (accessClient != null) accessClient.close();
        if (accessWorker != null) accessWorker.shutdownNow();
        if (workbench != null) {
            workbench.stopLoading();
            workbench.destroy();
            workbench = null;
        }
        super.onDestroy();
    }

    @Override protected void onStart() {
        super.onStart();
        microphoneForeground = true;
        if (BuildConfig.MICROPHONE_CAPTURE && workbench != null) workbench.onResume();
        if (microphone != null && microphone.started()) mediaPageshow();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        scheduleHoldRefresh();
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) scheduleHoldRefresh();
        else disconnectHold();
    }

    @Override protected void onPause() {
        resumed = false;
        disconnectHold();
        super.onPause();
    }

    // Keep the legacy permission broker alive through a system dialog until onStop.
    @Override protected void onStop() {
        disconnectHold();
        ++microphonePageGeneration;
        microphoneForeground = false;
        boolean cleanup = microphone != null && microphone.stopped();
        if (cleanup || microphoneCleanupPage()) mediaPagehide();
        if (BuildConfig.MICROPHONE_CAPTURE && workbench != null) workbench.onPause();
        super.onStop();
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        state.putBoolean(HOLD_AWAITING, askingHold);
        state.putBoolean(MICROPHONE_AWAITING, microphone != null && microphone.awaitingSystemResult());
        super.onSaveInstanceState(state);
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(code, permissions, grants);
        if (HOLD && code == HOLD_PERMISSION_REQUEST) {
            if (!askingHold) return;
            askingHold = false;
            deniedHold = !MicrophonePolicy.audioGrantedResult(permissions, grants);
            if (claimedSession && albumPageReady) {
                final String tip = deniedHold ? "麦克风未获授权" : "已允许麦克风，请重新按住";
                final TextView bar = albumStatus;
                albumMessage(tip);
                if (bar != null) bar.postDelayed(() -> {
                    if (!destroyed && claimedSession && albumStatus == bar && tip.contentEquals(bar.getText()))
                        albumMessage("合成试点 · 已核验");
                }, 4000);
            }
            disconnectHold();
            scheduleHoldRefresh(); // Only a new down and start on a new port can start capture.
            return;
        }
        if (code != MICROPHONE_PERMISSION_REQUEST || microphone == null) return;
        microphone.systemResult(MicrophonePolicy.audioGrantedResult(permissions, grants));
    }
}
