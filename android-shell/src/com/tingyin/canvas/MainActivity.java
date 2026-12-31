package com.tingyin.canvas;

import android.app.Activity;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.os.Build;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.widget.Toast;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.graphics.Color;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.text.InputType;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.HashSet;
import java.util.Set;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 听音 Canvas 手机壳：连接页（assets/index.html）+ 原生桥接。
 * 桥接两件事：
 * 1) http 请求（仙宫云 API 无 CORS，WebView 里 fetch 会被拦，必须走原生）；
 * 2) 仙宫云令牌用 Android Keystore 的 AES-GCM 密钥加密后存本机
 *    SharedPreferences，明文不落盘、不出手机（只进 Authorization 头）。
 */
public class MainActivity extends Activity {
    private WebView web;
    private WebView subWeb;          // App 内打开注册/令牌页
    private LinearLayout overlay;    // 内嵌页容器（顶栏 + subWeb）
    private TextView overlayTitle;
    private ProgressBar overlayProgress;
    private ValueCallback<Uri[]> fileCallback;
    private final Set<String> authAutoTried = new HashSet<String>();
    private volatile boolean assetPage = true; // 桥接只给本机连接页用，远程画布页拿不到令牌
    private String pendingImportId, pendingImportUrl, pendingImportAuth;

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        web.setWebViewClient(new AuthWebViewClient(true));
        web.addJavascriptInterface(new Bridge(), "TingyinNative");
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = params.createIntent();
                try {
                    startActivityForResult(intent, 1001);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });
        web.setDownloadListener(new CanvasDownloadListener());
        buildOverlay();
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0a0e13"));
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(overlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            web.loadUrl("file:///android_asset/index.html");
        }
    }

    /** 注册/令牌页的 App 内 WebView：顶栏（返回/标题/进度）+ 页面，链接不外露。 */
    private void buildOverlay() {
        overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setBackgroundColor(Color.parseColor("#0a0e13"));
        overlay.setVisibility(View.GONE);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#0d1219"));
        bar.setPadding(dp(8), dp(10), dp(16), dp(10));

        TextView back = new TextView(this);
        back.setText("\u2039  返回");
        back.setTextColor(Color.parseColor("#5eead4"));
        back.setTextSize(15);
        back.setPadding(dp(10), dp(8), dp(14), dp(8));
        back.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { closeOverlay(); }
        });
        bar.addView(back);

        overlayTitle = new TextView(this);
        overlayTitle.setTextColor(Color.parseColor("#f4f6f8"));
        overlayTitle.setTextSize(16);
        overlayTitle.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        bar.addView(overlayTitle);
        overlay.addView(bar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        overlayProgress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        overlayProgress.setMax(100);
        overlay.addView(overlayProgress, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(2)));

        subWeb = new WebView(this);
        WebSettings ss = subWeb.getSettings();
        ss.setJavaScriptEnabled(true);
        ss.setDomStorageEnabled(true);
        ss.setDatabaseEnabled(true);
        ss.setLoadWithOverviewMode(true);
        ss.setUseWideViewPort(true);
        ss.setBuiltInZoomControls(true);
        ss.setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(subWeb, true);
        subWeb.setWebViewClient(new AuthWebViewClient(false));
        subWeb.setWebChromeClient(new WebChromeClient() {
            @Override public void onProgressChanged(WebView view, int progress) {
                overlayProgress.setProgress(progress);
                overlayProgress.setVisibility(progress >= 100 ? View.GONE : View.VISIBLE);
            }
        });
        subWeb.setDownloadListener(new CanvasDownloadListener());
        overlay.addView(subWeb, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
    }


    /**
     * HTTP Basic Auth：WebView 默认直接取消登录框，云端画布开启访问鉴权时
     * 只剩黑屏说明页。这里接管：有本机记住的凭据先自动登录（每站只试一次，
     * 防错密码死循环），没有/不对就弹原生账号密码框，记住则 Keystore 加密存本机。
     */
    private class AuthWebViewClient extends WebViewClient {
        private final boolean main;
        AuthWebViewClient(boolean main) { this.main = main; }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            if (main) assetPage = url != null && url.startsWith("file:///android_asset/");
        }

        @Override
        public void onReceivedHttpAuthRequest(final WebView view,
                final HttpAuthHandler handler, final String host, final String realm) {
            final String key = host + "|" + (realm == null ? "" : realm);
            String[] saved = CredStore.load(MainActivity.this, key);
            if (saved != null && !authAutoTried.contains(key)) {
                authAutoTried.add(key);
                view.setHttpAuthUsernamePassword(host, realm, saved[0], saved[1]);
                handler.proceed(saved[0], saved[1]);
                return;
            }
            // 走到这里：没记住，或记住的已试过仍被拒（密码不对/已改）
            final boolean retry = saved != null;
            final EditText userIn = new EditText(MainActivity.this);
            userIn.setHint("画布账号");
            userIn.setSingleLine(true);
            userIn.setInputType(InputType.TYPE_CLASS_TEXT
                    | InputType.TYPE_TEXT_VARIATION_NORMAL);
            if (saved != null) userIn.setText(saved[0]);
            final EditText passIn = new EditText(MainActivity.this);
            passIn.setHint("画布密码");
            passIn.setSingleLine(true);
            passIn.setInputType(InputType.TYPE_CLASS_TEXT
                    | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            final CheckBox remember = new CheckBox(MainActivity.this);
            remember.setText("记住，下次自动登录");
            remember.setChecked(true);
            LinearLayout box = new LinearLayout(MainActivity.this);
            box.setOrientation(LinearLayout.VERTICAL);
            int pad = dp(20);
            box.setPadding(pad, dp(4), pad, 0);
            box.addView(userIn);
            box.addView(passIn);
            box.addView(remember);
            new AlertDialog.Builder(MainActivity.this)
                    .setTitle("登录画布")
                    .setMessage(retry
                            ? "记住的账号密码没通过，请重新输入。这是画布的访问鉴权账号（云端镜像里预置的那套），不是仙宫云令牌。"
                            : "这台云端画布开启了访问鉴权。请输入画布账号密码（云端镜像里预置的那套），不是仙宫云令牌。")
                    .setView(box)
                    .setCancelable(false)
                    .setPositiveButton("登录", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int w) {
                            String u = userIn.getText().toString().trim();
                            String pw = passIn.getText().toString();
                            if (remember.isChecked()) {
                                CredStore.save(MainActivity.this, key, u, pw);
                            } else {
                                CredStore.clear(MainActivity.this, key);
                            }
                            authAutoTried.add(key); // 本次手动输入只试一次，错了再弹窗
                            view.setHttpAuthUsernamePassword(host, realm, u, pw);
                            handler.proceed(u, pw);
                        }
                    })
                    .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int w) {
                            handler.cancel();
                            if (main) {
                                // 回连接页，别停在鉴权黑屏上；实例仍在计费，连接页可销毁
                                view.loadUrl("file:///android_asset/index.html");
                            } else {
                                closeOverlay();
                            }
                        }
                    })
                    .show();
            (saved != null && !saved[0].isEmpty() ? passIn : userIn).requestFocus();
        }
    }

    private boolean isAllowedHost(String url) {
        try {
            Uri uri = Uri.parse(url == null ? "" : url);
            String host = uri.getHost();
            return "https".equals(uri.getScheme()) && host != null
                    && (host.equals("xiangongyun.com") || host.endsWith(".xiangongyun.com"));
        } catch (Exception e) {
            return false;
        }
    }

    private void openOverlay(final String url, final String title) {
        runOnUiThread(new Runnable() {
            @Override public void run() {
                if (!isAllowedHost(url)) return;
                overlayTitle.setText(title == null || title.isEmpty() ? "仙宫云" : title);
                overlay.setVisibility(View.VISIBLE);
                subWeb.loadUrl(url);
            }
        });
    }

    private void closeOverlay() {
        overlay.setVisibility(View.GONE);
        subWeb.stopLoading();
        subWeb.loadUrl("about:blank");
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == 1001 && fileCallback != null) {
            fileCallback.onReceiveValue(
                    WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            fileCallback = null;
        }
        if (requestCode == 1002 && pendingImportId != null) {
            final String id = pendingImportId, url = pendingImportUrl, auth = pendingImportAuth;
            pendingImportId = null;
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                transferCb(id, -2, 0, 0, "已取消选择", null);
            } else {
                final Uri uri = data.getData();
                new Thread(new Runnable() {
                    @Override public void run() { uploadImport(id, url, auth, uri); }
                }).start();
            }
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && overlay.getVisibility() == View.VISIBLE) {
            if (subWeb.canGoBack()) subWeb.goBack(); else closeOverlay();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_BACK && web.canGoBack()) {
            web.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    // ---- 原生桥接 -------------------------------------------------------
    public class Bridge {
        /** 异步 HTTP：结果经 window.__tingyinCb(id, jsonString) 回 JS。 */
        @JavascriptInterface
        public void http(final String id, final String method, final String url,
                         final String bearer, final String bodyJson) {
            httpAuth(id, method, url,
                    bearer == null || bearer.isEmpty() ? "" : "Bearer " + bearer, bodyJson);
        }

        /** 同 http，但 Authorization 头由 JS 给全值（Bearer / Basic 都行）。 */
        @JavascriptInterface
        public void httpAuth(final String id, final String method, final String url,
                             final String authHeader, final String bodyJson) {
            if (!assetPage) return;
            new Thread(new Runnable() {
                @Override public void run() {
                    String out;
                    try {
                        out = doHttp(method, url, authHeader, bodyJson);
                    } catch (Exception e) {
                        try {
                            out = new JSONObject()
                                    .put("status", 0)
                                    .put("error", e.getClass().getSimpleName())
                                    .toString();
                        } catch (Exception ignored) { out = "{\"status\":0}"; }
                    }
                    final String js = "window.__tingyinCb&&window.__tingyinCb("
                            + JSONObject.quote(id) + "," + JSONObject.quote(out) + ")";
                    runOnUiThread(new Runnable() {
                        @Override public void run() { web.evaluateJavascript(js, null); }
                    });
                }
            }).start();
        }

        @JavascriptInterface
        public void saveToken(String token) {
            if (assetPage) TokenStore.save(MainActivity.this, token);
        }

        @JavascriptInterface
        public String loadToken() {
            return assetPage ? TokenStore.load(MainActivity.this) : "";
        }

        @JavascriptInterface
        public void clearToken() {
            if (assetPage) TokenStore.clear(MainActivity.this);
        }

        /** 简化画布页调云端 API 用：取该 host 记住的画布账号（user\npass），只给本机页。 */
        @JavascriptInterface
        public String basicAuthFor(String host) {
            if (!assetPage || host == null) return "";
            String[] c = CredStore.loadByHost(MainActivity.this, host);
            return c == null ? "" : c[0] + "\n" + c[1];
        }

        /** 选画布包（.zip/.json）并流式上传到画布 /api/imports，进度走 __tingyinTransfer。 */
        @JavascriptInterface
        public void pickAndImport(final String id, final String uploadUrl, final String authHeader) {
            if (!assetPage) return;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    pendingImportId = id; pendingImportUrl = uploadUrl; pendingImportAuth = authHeader;
                    Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                            "application/zip", "application/x-zip-compressed",
                            "application/json", "application/octet-stream"});
                    try { startActivityForResult(i, 1002); }
                    catch (Exception e) {
                        pendingImportId = null;
                        transferCb(id, 0, 0, 0, "打不开文件选择器", null);
                    }
                }
            });
        }

        /** 下载导出包到手机「下载」目录。 */
        @JavascriptInterface
        public void downloadAndSave(final String id, final String url,
                                    final String authHeader, final String filename) {
            if (!assetPage) return;
            new Thread(new Runnable() {
                @Override public void run() { downloadExport(id, url, authHeader, filename, false); }
            }).start();
        }

        /** 下载导出包后调起系统分享（微信/夸克/文件等）。 */
        @JavascriptInterface
        public void downloadAndShare(final String id, final String url,
                                     final String authHeader, final String filename) {
            if (!assetPage) return;
            new Thread(new Runnable() {
                @Override public void run() { downloadExport(id, url, authHeader, filename, true); }
            }).start();
        }

        /** 注册/令牌页在 App 内 WebView 打开；只放行仙宫云域名，防桥接被滥用。 */
        @JavascriptInterface
        public void openInApp(String url, String title) {
            if (assetPage) openOverlay(url, title);
        }

        /** 兼容旧调用：同样走 App 内 WebView，不再跳系统浏览器。 */
        @JavascriptInterface
        public void openUrl(String url) {
            if (assetPage) openOverlay(url, "");
        }
    }


    // ---- 导入导出（文件选择上传 / 下载保存分享） -------------------------
    private void transferCb(final String id, int status, long done, long total,
                            String message, String body) {
        try {
            JSONObject o = new JSONObject().put("status", status)
                    .put("done", done).put("total", total);
            if (message != null) o.put("message", message);
            if (body != null) o.put("body", body);
            final String js = "window.__tingyinTransfer&&window.__tingyinTransfer("
                    + JSONObject.quote(id) + "," + JSONObject.quote(o.toString()) + ")";
            runOnUiThread(new Runnable() {
                @Override public void run() { web.evaluateJavascript(js, null); }
            });
        } catch (Exception ignored) { }
    }

    private String[] queryNameSize(Uri uri) {
        String name = "canvas.zip"; long size = 0;
        Cursor c = null;
        try {
            c = getContentResolver().query(uri, null, null, null, null);
            if (c != null && c.moveToFirst()) {
                int ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int si = c.getColumnIndex(OpenableColumns.SIZE);
                if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni);
                if (si >= 0 && !c.isNull(si)) size = c.getLong(si);
            }
        } catch (Exception ignored) { }
        finally { if (c != null) c.close(); }
        return new String[]{ name, String.valueOf(size) };
    }

    private void uploadImport(String id, String url, String auth, Uri uri) {
        try {
            String[] ns = queryNameSize(uri);
            String name = ns[0];
            long total = Long.parseLong(ns[1]);
            String boundary = "----tingyin" + System.currentTimeMillis();
            HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(20000); c.setReadTimeout(120000);
            c.setRequestMethod("POST"); c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
            if (auth != null && !auth.isEmpty()) c.setRequestProperty("Authorization", auth);
            c.setChunkedStreamingMode(64 * 1024);
            OutputStream os = c.getOutputStream();
            String safeName = name.replace("\"", "_").replace("\r", "_").replace("\n", "_");
            os.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"files\"; filename=\""
                    + safeName + "\"\r\nContent-Type: application/octet-stream\r\n\r\n")
                    .getBytes(StandardCharsets.UTF_8));
            InputStream in = getContentResolver().openInputStream(uri);
            if (in == null) throw new Exception("读不到所选文件");
            byte[] buf = new byte[64 * 1024]; long done = 0; int n; long lastCb = 0;
            transferCb(id, -1, 0, total, "正在上传 " + name, null);
            while ((n = in.read(buf)) > 0) {
                os.write(buf, 0, n); done += n;
                long now = System.currentTimeMillis();
                if (now - lastCb > 400) { lastCb = now; transferCb(id, -1, done, total, null, null); }
            }
            in.close();
            os.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
            os.close();
            int status = c.getResponseCode();
            InputStream rin = status >= 400 ? c.getErrorStream() : c.getInputStream();
            StringBuilder sb = new StringBuilder();
            if (rin != null) {
                BufferedReader r = new BufferedReader(new InputStreamReader(rin, StandardCharsets.UTF_8));
                String line; while ((line = r.readLine()) != null) sb.append(line);
                r.close();
            }
            c.disconnect();
            transferCb(id, status, done, total, name, sb.toString());
        } catch (Exception e) {
            transferCb(id, 0, 0, 0, "上传失败：" + e.getClass().getSimpleName(), null);
        }
    }

    private String safeFileName(String name, String fallback) {
        String n = name == null ? "" : name.trim();
        n = n.replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_");
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = fallback;
        return n;
    }

    private void downloadExport(String id, String url, String auth, String filename, boolean share) {
        try {
            String name = safeFileName(filename, "tingyin-canvas-export.zip");
            HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(20000); c.setReadTimeout(120000);
            if (auth != null && !auth.isEmpty()) c.setRequestProperty("Authorization", auth);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) c.setRequestProperty("Cookie", cookie);
            int status = c.getResponseCode();
            if (status >= 400) {
                transferCb(id, status, 0, 0, "下载失败 HTTP " + status, null);
                c.disconnect(); return;
            }
            long total = c.getContentLengthLong();
            String disp = c.getHeaderField("Content-Disposition");
            if ((filename == null || filename.isEmpty()) && disp != null) {
                java.util.regex.Matcher m = java.util.regex.Pattern
                        .compile("filename\\*?=(?:UTF-8''|\\\")?([^\\\";]+)").matcher(disp);
                if (m.find()) name = safeFileName(
                        java.net.URLDecoder.decode(m.group(1), "UTF-8"), name);
            }
            OutputStream os; File shareFile = null; Uri savedUri = null;
            if (share) {
                File dir = new File(getCacheDir(), "shared");
                if (!dir.exists()) dir.mkdirs();
                shareFile = new File(dir, name);
                os = new FileOutputStream(shareFile);
            } else if (Build.VERSION.SDK_INT >= 29) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                v.put(MediaStore.Downloads.MIME_TYPE, "application/zip");
                v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                savedUri = getContentResolver().insert(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (savedUri == null) throw new Exception("无法写入下载目录");
                os = getContentResolver().openOutputStream(savedUri);
            } else {
                File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir != null && !dir.exists()) dir.mkdirs();
                shareFile = new File(dir, name);
                os = new FileOutputStream(shareFile);
            }
            InputStream in = c.getInputStream();
            byte[] buf = new byte[64 * 1024]; long done = 0; int n; long lastCb = 0;
            transferCb(id, -1, 0, total, "正在下载 " + name, null);
            while ((n = in.read(buf)) > 0) {
                os.write(buf, 0, n); done += n;
                long now = System.currentTimeMillis();
                if (now - lastCb > 400) { lastCb = now; transferCb(id, -1, done, total, null, null); }
            }
            in.close(); os.close(); c.disconnect();
            if (share && shareFile != null) {
                final File f = shareFile; final String fn = name;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        Uri u = Uri.parse("content://com.tingyin.canvas.share/" + Uri.encode(fn));
                        Intent i = new Intent(Intent.ACTION_SEND);
                        i.setType("application/zip");
                        i.putExtra(Intent.EXTRA_STREAM, u);
                        i.putExtra(Intent.EXTRA_SUBJECT, fn);
                        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        try { startActivity(Intent.createChooser(i, "分享画布包")); }
                        catch (Exception e) {
                            Toast.makeText(MainActivity.this, "没有可分享的应用",
                                    Toast.LENGTH_LONG).show();
                        }
                    }
                });
                transferCb(id, 200, done, total, "已下载，选一个应用分享", null);
            } else {
                transferCb(id, 200, done, total, "已保存到手机「下载」：" + name, null);
            }
        } catch (Exception e) {
            transferCb(id, 0, 0, 0, "下载失败：" + e.getClass().getSimpleName(), null);
        }
    }

    /** 完整版 Web 里点导出下载时 WebView 默认不处理，这里接管：带登录凭据下载并分享/保存。 */
    private class CanvasDownloadListener implements DownloadListener {
        @Override
        public void onDownloadStart(final String url, String userAgent,
                String contentDisposition, String mimeType, long contentLength) {
            if (url == null || url.startsWith("blob:") || url.startsWith("data:")) {
                Toast.makeText(MainActivity.this, "这类文件请用画布页的导出按钮",
                        Toast.LENGTH_LONG).show();
                return;
            }
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            String auth = "";
            try {
                String host = Uri.parse(url).getHost();
                String[] cred = host == null ? null : CredStore.loadByHost(MainActivity.this, host);
                if (cred != null) auth = "Basic " + Base64.encodeToString(
                        (cred[0] + ":" + cred[1]).getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
            } catch (Exception ignored) { }
            final String a = auth, fn = name;
            Toast.makeText(MainActivity.this, "正在下载 " + fn + "…", Toast.LENGTH_SHORT).show();
            new Thread(new Runnable() {
                @Override public void run() {
                    // Web 端导出：下完直接调起分享，可存夸克/微信/文件
                    downloadExport("webdl", url, a, fn, true);
                }
            }).start();
        }
    }

    /** 分享导出包的只读文件提供者（cache/shared 下，防路径穿越）。 */
    public static class ShareProvider extends ContentProvider {
        private File fileFor(Uri uri) {
            String name = uri.getLastPathSegment();
            if (name == null) return null;
            name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
            File dir = new File(getContext().getCacheDir(), "shared");
            File f = new File(dir, name);
            try {
                if (!f.getCanonicalPath().startsWith(dir.getCanonicalPath())) return null;
            } catch (Exception e) { return null; }
            return f;
        }
        @Override public boolean onCreate() { return true; }
        @Override public Cursor query(Uri uri, String[] p, String s, String[] a, String o) {
            MatrixCursor c = new MatrixCursor(new String[]{
                    OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
            File f = fileFor(uri);
            if (f != null && f.exists()) c.addRow(new Object[]{ f.getName(), f.length() });
            return c;
        }
        @Override public String getType(Uri uri) { return "application/zip"; }
        @Override public Uri insert(Uri uri, ContentValues v) { return null; }
        @Override public int delete(Uri uri, String s, String[] a) { return 0; }
        @Override public int update(Uri uri, ContentValues v, String s, String[] a) { return 0; }
        @Override public ParcelFileDescriptor openFile(Uri uri, String mode)
                throws java.io.FileNotFoundException {
            File f = fileFor(uri);
            if (f == null || !f.exists()) throw new java.io.FileNotFoundException();
            return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
        }
    }

    private String doHttp(String method, String url, String authHeader, String bodyJson)
            throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(60000);
        c.setRequestMethod(method == null || method.isEmpty() ? "GET" : method);
        c.setRequestProperty("Accept", "application/json");
        if (authHeader != null && !authHeader.isEmpty()) {
            c.setRequestProperty("Authorization", authHeader);
        }
        if (bodyJson != null && !bodyJson.isEmpty() && !"GET".equalsIgnoreCase(method)) {
            byte[] body = bodyJson.getBytes(StandardCharsets.UTF_8);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            c.setFixedLengthStreamingMode(body.length);
            OutputStream os = c.getOutputStream();
            os.write(body);
            os.close();
        }
        int status = c.getResponseCode();
        InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
        StringBuilder sb = new StringBuilder();
        if (in != null) {
            BufferedReader r = new BufferedReader(
                    new InputStreamReader(in, StandardCharsets.UTF_8));
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
        }
        c.disconnect();
        return new JSONObject().put("status", status).put("body", sb.toString()).toString();
    }

    // ---- 令牌加密存储（Android Keystore AES-GCM） -------------------------
    static class TokenStore {
        private static final String ALIAS = "tingyin_xgy_token";
        private static final String PREF = "tingyin_secrets";
        private static final String KEY_CT = "xgy_token_ct";
        private static final String KEY_IV = "xgy_token_iv";

        private static SecretKey key() throws Exception {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            if (ks.containsAlias(ALIAS)) {
                return ((KeyStore.SecretKeyEntry) ks.getEntry(ALIAS, null)).getSecretKey();
            }
            KeyGenerator g = KeyGenerator.getInstance(
                    KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            g.init(new KeyGenParameterSpec.Builder(ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build());
            return g.generateKey();
        }

        static void save(Activity a, String token) {
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, key());
                byte[] ct = cipher.doFinal(
                        (token == null ? "" : token).getBytes(StandardCharsets.UTF_8));
                a.getSharedPreferences(PREF, MODE_PRIVATE).edit()
                        .putString(KEY_CT, Base64.encodeToString(ct, Base64.NO_WRAP))
                        .putString(KEY_IV, Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                        .apply();
            } catch (Exception ignored) {
                // 加密失败就不存，绝不明文落盘
            }
        }

        static String load(Activity a) {
            try {
                SharedPreferences p = a.getSharedPreferences(PREF, MODE_PRIVATE);
                String ct = p.getString(KEY_CT, "");
                String iv = p.getString(KEY_IV, "");
                if (ct.isEmpty() || iv.isEmpty()) return "";
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key(),
                        new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
                return new String(cipher.doFinal(Base64.decode(ct, Base64.NO_WRAP)),
                        StandardCharsets.UTF_8);
            } catch (Exception e) {
                return "";
            }
        }

        static void saveRaw(Activity a, String prefKey, String value) {
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, key());
                byte[] ct = cipher.doFinal(
                        (value == null ? "" : value).getBytes(StandardCharsets.UTF_8));
                a.getSharedPreferences(PREF, MODE_PRIVATE).edit()
                        .putString(prefKey + "_ct", Base64.encodeToString(ct, Base64.NO_WRAP))
                        .putString(prefKey + "_iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                        .apply();
            } catch (Exception ignored) { }
        }

        static String loadRaw(Activity a, String prefKey) {
            try {
                SharedPreferences p = a.getSharedPreferences(PREF, MODE_PRIVATE);
                String ct = p.getString(prefKey + "_ct", "");
                String iv = p.getString(prefKey + "_iv", "");
                if (ct.isEmpty() || iv.isEmpty()) return "";
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key(),
                        new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
                return new String(cipher.doFinal(Base64.decode(ct, Base64.NO_WRAP)),
                        StandardCharsets.UTF_8);
            } catch (Exception e) { return ""; }
        }

        static void clearRaw(Activity a, String prefKey) {
            a.getSharedPreferences(PREF, MODE_PRIVATE).edit()
                    .remove(prefKey + "_ct").remove(prefKey + "_iv").apply();
        }

        static void clear(Activity a) {
            a.getSharedPreferences(PREF, MODE_PRIVATE).edit()
                    .remove(KEY_CT).remove(KEY_IV).apply();
        }
    }

    /** 画布 Basic Auth 凭据：按 host|realm 加密存本机（同令牌的 Keystore 密钥）。 */
    static class CredStore {
        private static String prefKey(String key) {
            return "httpauth_" + Integer.toHexString(key.hashCode());
        }
        static void save(Activity a, String key, String user, String pass) {
            TokenStore.saveRaw(a, prefKey(key), user + "\n" + pass);
            // 再按 host 存一份：简化画布页调 API 时只知道 host，不知道 realm
            String host = key.split("\\|", 2)[0];
            TokenStore.saveRaw(a, prefKey(host + "|"), user + "\n" + pass);
        }
        static String[] loadByHost(Activity a, String host) {
            String v = TokenStore.loadRaw(a, prefKey(host + "|"));
            int i = v.indexOf('\n');
            if (i < 0) return null;
            return new String[]{ v.substring(0, i), v.substring(i + 1) };
        }
        static String[] load(Activity a, String key) {
            String v = TokenStore.loadRaw(a, prefKey(key));
            int i = v.indexOf('\n');
            if (i < 0) return null;
            return new String[]{ v.substring(0, i), v.substring(i + 1) };
        }
        static void clear(Activity a, String key) {
            TokenStore.clearRaw(a, prefKey(key));
        }
    }
}
