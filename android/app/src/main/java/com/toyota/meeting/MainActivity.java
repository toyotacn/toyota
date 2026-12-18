package com.toyota.meeting;

import android.Manifest;
import android.app.ActivityManager;
import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

public final class MainActivity extends Activity {
    private static final String PREFERENCES = "meeting";
    private static final String SERVER_URL = "server_url";
    private static final String ACTIVE_CALL = "active_call";
    private static final String ACTIVE_ROOM_CODE = "active_room_code";
    private static final int WEB_AUDIO_PERMISSION_REQUEST = 10;
    private static final int NOTIFICATION_PERMISSION_REQUEST = 11;
    private static final int CALL_AUDIO_PERMISSION_REQUEST = 12;

    private WebView webView;
    private Uri serverUri;
    private PermissionRequest pendingAudioRequest;
    private String pendingCallCode;
    private String activeRoomCode;
    private volatile boolean callActive;
    private boolean receiverRegistered;

    private final BroadcastReceiver callEventReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String type = intent.getStringExtra("type");
            String message = intent.getStringExtra("message");
            if ("ended".equals(type) || "error".equals(type)) clearActiveCallState();
            dispatchNativeEvent(type, message);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        IntentFilter filter = new IntentFilter(CallKeepAliveService.ACTION_EVENT);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(callEventReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(callEventReceiver, filter);
        }
        receiverRegistered = true;
        android.content.SharedPreferences preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE);
        callActive = preferences.getBoolean(ACTIVE_CALL, false);
        activeRoomCode = preferences.getString(ACTIVE_ROOM_CODE, null);
        if (callActive && !isCallServiceRunning()) clearActiveCallState();
        String savedUrl = preferences.getString(SERVER_URL, "");
        Uri savedUri = parseServerUri(savedUrl);
        if (savedUri == null) {
            showServerSetup();
        } else {
            loadMeeting(savedUri);
        }
    }

    private void showServerSetup() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int padding = (int) (24 * getResources().getDisplayMetrics().density);
        layout.setPadding(padding, padding, padding, padding);

        TextView heading = new TextView(this);
        heading.setText("连接会议服务");
        heading.setTextSize(24);
        layout.addView(heading);

        EditText urlInput = new EditText(this);
        urlInput.setSingleLine(true);
        urlInput.setInputType(
            android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI
        );
        urlInput.setHint("https://meeting.example.com");
        layout.addView(urlInput);

        Button connectButton = new Button(this);
        connectButton.setText("连接");
        connectButton.setOnClickListener(view -> {
            Uri uri = parseServerUri(urlInput.getText().toString().trim());
            if (uri == null) {
                urlInput.setError("请输入有效的 HTTPS 会议网址");
                return;
            }
            getSharedPreferences(PREFERENCES, MODE_PRIVATE)
                .edit()
                .putString(SERVER_URL, uri.toString())
                .apply();
            loadMeeting(uri);
        });
        layout.addView(connectButton);
        setContentView(layout);
    }

    private Uri parseServerUri(String value) {
        Uri uri = Uri.parse(value);
        if (!"https".equalsIgnoreCase(uri.getScheme())
            || uri.getHost() == null
            || uri.getUserInfo() != null) {
            return null;
        }
        return uri;
    }

    private void loadMeeting(Uri uri) {
        serverUri = uri;
        webView = new WebView(this);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        webView.addJavascriptInterface(new MeetingBridge(), "AndroidMeeting");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (callActive && activeRoomCode != null) {
                    String code = org.json.JSONObject.quote(activeRoomCode);
                    view.evaluateJavascript(
                        "window.enterNativeMeeting&&window.enterNativeMeeting(" + code + ");",
                        null
                    );
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri destination = request.getUrl();
                if (sameOrigin(serverUri, destination)) return false;
                Toast.makeText(MainActivity.this, "已阻止离开会议服务网址", Toast.LENGTH_SHORT).show();
                return true;
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> handleWebPermissionRequest(request));
            }
        });
        setContentView(webView);
        webView.loadUrl(uri.toString());
    }

    private boolean sameOrigin(Uri first, Uri second) {
        if (first == null || second == null || first.getHost() == null || second.getHost() == null) return false;
        int firstPort = first.getPort() < 0 ? 443 : first.getPort();
        int secondPort = second.getPort() < 0 ? 443 : second.getPort();
        return "https".equalsIgnoreCase(second.getScheme())
            && first.getHost().equalsIgnoreCase(second.getHost())
            && firstPort == secondPort;
    }

    private void handleWebPermissionRequest(PermissionRequest request) {
        if (webView == null || !sameOrigin(serverUri, Uri.parse(request.getOrigin().toString()))) {
            request.deny();
            return;
        }
        boolean asksForAudio = false;
        for (String resource : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                asksForAudio = true;
                break;
            }
        }
        if (!asksForAudio || !callActive) {
            request.deny();
            return;
        }

        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
            return;
        }
        if (pendingAudioRequest != null) pendingAudioRequest.deny();
        pendingAudioRequest = request;
        requestPermissions(
            new String[] { Manifest.permission.RECORD_AUDIO },
            WEB_AUDIO_PERMISSION_REQUEST
        );
    }

    private void requestIgnoreBatteryOptimizations() {
        PowerManager power = getSystemService(PowerManager.class);
        if (power == null || power.isIgnoringBatteryOptimizations(getPackageName())) return;
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                .setData(Uri.parse("package:" + getPackageName())));
        } catch (RuntimeException ignored) {
            // Some devices do not expose this screen; the foreground service still runs.
        }
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33
            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(
                new String[] { Manifest.permission.POST_NOTIFICATIONS },
                NOTIFICATION_PERMISSION_REQUEST
            );
        }
    }

    @Override
    public void onRequestPermissionsResult(
        int requestCode,
        String[] permissions,
        int[] grantResults
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == NOTIFICATION_PERMISSION_REQUEST) return;
        boolean granted = grantResults.length > 0
            && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (requestCode == WEB_AUDIO_PERMISSION_REQUEST && pendingAudioRequest != null) {
            PermissionRequest request = pendingAudioRequest;
            pendingAudioRequest = null;
            if (granted && callActive) {
                request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
            } else {
                request.deny();
            }
        } else if (requestCode == CALL_AUDIO_PERMISSION_REQUEST) {
            String code = pendingCallCode;
            pendingCallCode = null;
            if (granted && code != null) startNativeCall(code);
            else dispatchNativeEvent("error", "需要麦克风权限才能加入会议");
        }
    }

    private void startNativeCall(String code) {
        if (callActive || pendingCallCode != null) {
            dispatchNativeEvent("status", "已在通话中");
            return;
        }
        if (serverUri == null) {
            dispatchNativeEvent("error", "请先配置会议网址");
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingCallCode = code;
            requestPermissions(
                new String[] { Manifest.permission.RECORD_AUDIO },
                CALL_AUDIO_PERMISSION_REQUEST
            );
            return;
        }

        callActive = true;
        Intent service = new Intent(this, CallKeepAliveService.class)
            .setAction(CallKeepAliveService.ACTION_START)
            .putExtra(CallKeepAliveService.EXTRA_SERVER_URL, serverUri.toString())
            .putExtra(CallKeepAliveService.EXTRA_ROOM_CODE, code);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(service);
            } else {
                startService(service);
            }
            activeRoomCode = code;
            getSharedPreferences(PREFERENCES, MODE_PRIVATE)
                .edit()
                .putBoolean(ACTIVE_CALL, true)
                .putString(ACTIVE_ROOM_CODE, code)
                .apply();
            requestNotificationPermission();
            requestIgnoreBatteryOptimizations();
            updateAutoEnterPictureInPicture(true);
        } catch (RuntimeException error) {
            clearActiveCallState();
            dispatchNativeEvent("error", "无法启动 Android 通话服务");
        }
    }

    private boolean isCallServiceRunning() {
        ActivityManager manager = getSystemService(ActivityManager.class);
        for (ActivityManager.RunningServiceInfo service : manager.getRunningServices(Integer.MAX_VALUE)) {
            if (CallKeepAliveService.class.getName().equals(service.service.getClassName())) return true;
        }
        return false;
    }

    // Android 12+ enters PiP by itself when the user swipes home or switches apps with
    // gesture navigation, where onUserLeaveHint is not reliable. Older versions rely on
    // onUserLeaveHint and the back button below.
    private void updateAutoEnterPictureInPicture(boolean enabled) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
        try {
            setPictureInPictureParams(
                new PictureInPictureParams.Builder()
                    .setAspectRatio(new android.util.Rational(16, 9))
                    .setAutoEnterEnabled(enabled)
                    .build()
            );
        } catch (RuntimeException ignored) {
            // The device may not allow picture-in-picture; the foreground service still runs.
        }
    }

    private void clearActiveCallState() {
        callActive = false;
        updateAutoEnterPictureInPicture(false);
        activeRoomCode = null;
        getSharedPreferences(PREFERENCES, MODE_PRIVATE)
            .edit()
            .remove(ACTIVE_CALL)
            .remove(ACTIVE_ROOM_CODE)
            .apply();
    }

    private void dispatchNativeEvent(String type, String message) {
        if (webView == null || type == null) return;
        try {
            org.json.JSONObject event = new org.json.JSONObject()
                .put("type", type)
                .put("message", message == null ? "" : message);
            String script = "window.onNativeMeetingEvent&&window.onNativeMeetingEvent("
                + event + ");";
            webView.post(() -> webView.evaluateJavascript(script, null));
        } catch (org.json.JSONException error) {
            Toast.makeText(this, "无法更新通话状态", Toast.LENGTH_SHORT).show();
        }
    }

    private final class MeetingBridge {
        @android.webkit.JavascriptInterface
        public void setCallActive(boolean active) {
            callActive = active;
            runOnUiThread(() -> updateAutoEnterPictureInPicture(active));
        }

        @android.webkit.JavascriptInterface
        public void joinMeeting(String code) {
            runOnUiThread(() -> {
                String pageUrl = webView == null ? null : webView.getUrl();
                if (pageUrl == null || !sameOrigin(serverUri, Uri.parse(pageUrl))) return;
                String normalizedCode = code == null ? "" : code.replaceAll("[^A-Za-z0-9]", "");
                normalizedCode = normalizedCode.substring(0, Math.min(8, normalizedCode.length()))
                    .toUpperCase(java.util.Locale.ROOT);
                if (normalizedCode.isEmpty()) {
                    dispatchNativeEvent("error", "请输入会议码");
                    return;
                }
                startNativeCall(normalizedCode);
            });
        }

        @android.webkit.JavascriptInterface
        public void setMuted(boolean muted) {
            if (!callActive) return;
            Intent service = new Intent(MainActivity.this, CallKeepAliveService.class)
                .setAction(CallKeepAliveService.ACTION_SET_MUTED)
                .putExtra(CallKeepAliveService.EXTRA_MUTED, muted);
            startService(service);
        }

        @android.webkit.JavascriptInterface
        public void leaveMeeting() {
            runOnUiThread(() -> {
                clearActiveCallState();
                startService(new Intent(MainActivity.this, CallKeepAliveService.class)
                    .setAction(CallKeepAliveService.ACTION_STOP));
            });
        }
    }

    @Override
    public void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (callActive
            && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && !isInPictureInPictureMode()) {
            enterPictureInPictureMode(
                new PictureInPictureParams.Builder()
                    .setAspectRatio(new android.util.Rational(16, 9))
                    .build()
            );
        }
    }

    @Override
    public void onBackPressed() {
        if (callActive
            && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && !isInPictureInPictureMode()) {
            enterPictureInPictureMode(
                new PictureInPictureParams.Builder()
                    .setAspectRatio(new android.util.Rational(16, 9))
                    .build()
            );
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (receiverRegistered) unregisterReceiver(callEventReceiver);
        super.onDestroy();
    }
}
