package cn.yunjiuzhang.billing;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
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
import java.io.ByteArrayInputStream;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Native first-device claim is feature-gated. No JS bridge or browser credential collection. */
public final class MainActivity extends Activity {
    private OriginPolicy origin;
    private WebView workbench;
    private FirstDeviceClient accessClient;
    private ExecutorService accessWorker;
    private AlbumHttpSource albumSource;
    private AlbumSave albumSave;
    private TextView albumStatus;
    private volatile boolean albumPageReady;
    private volatile boolean albumPageFailed;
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
                + "正式登录、换机恢复、录音、相册保存和锁屏提醒尚待接入与实机验证。", 16);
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

    private void showAccess(String message, boolean error) {
        if (destroyed || !firstDeviceEnabled()) return;
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        page.setPadding(padding, padding, padding, padding);
        addText(page, "云酒账·店内打单", 24);
        addText(page, "合成联调手机授权 · " + BuildConfig.VERSION_NAME, 16);
        addText(page, "服务：" + origin.normalizedOrigin(), 16);
        TextView status = new TextView(this);
        status.setText(message);
        status.setTextSize(18);
        status.setTextColor(error ? 0xffa02020 : 0xff202020);
        page.addView(status);
        addText(page, "账号和密码只在系统浏览器的原登录页面输入。此页不接收密码、验证码或浏览器登录内容。", 16);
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
        addText(page, "服务器核验成功后才打开合成测试工作台。本轮支持电子单及原生相册保存；换机、手机号恢复、录音及通知仍待后续接线。", 15);
        setContentView(page);
    }

    private boolean current(long operation) { return !destroyed && operation == generation; }

    private void beginChallenge() {
        if (!firstDeviceEnabled() || busy || destroyed) return;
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
            cancelAlbum();
            if (failure.startNewChallenge) { requestId = null; approvalUrl = null; }
            showAccess(failure.userMessage(), true);
        });
    }

    private boolean allowedRequest(String url, String method) {
        if (AlbumPolicy.isReserved(url)) return false;
        return BusinessAccess.canRequest(BuildConfig.FIRST_DEVICE_ACCESS, claimedSession, origin, url, method);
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
        settings.setUserAgentString(settings.getUserAgentString() + " " + AlbumPolicy.UA_TOKEN);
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
            @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }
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
                if (request.isForMainFrame()) { albumPageFailed = true; cancelAlbum(); }
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame()) { albumPageFailed = true; cancelAlbum(); }
                if ((response.getStatusCode() == 401 || response.getStatusCode() == 403)
                        && origin.allowsNavigation(request.getUrl().toString())
                        && request.getUrl().getPath() != null && request.getUrl().getPath().startsWith("/api/")) {
                    runOnUiThread(() -> { if (claimedSession) recheckAccess("会话已失效或手机权限被拒绝，请重新核验授权。"); });
                }
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                albumPageFailed = true;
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
        addText(page, "合成联调 · 仅电子开单", 15);
        Button recheck = new Button(this);
        recheck.setText("重新核验手机授权");
        recheck.setOnClickListener(view -> recheckAccess("请重新申请，由服务器核验本机的当前权限。"));
        page.addView(recheck);
        albumStatus = new TextView(this);
        albumStatus.setText("图片保存结果将显示在这里。");
        albumStatus.setTextSize(15);
        page.addView(albumStatus);
        page.addView(workbench, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(page);
    }

    @Override protected void onDestroy() {
        destroyed = true;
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
}
