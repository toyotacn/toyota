package com.toyota.meeting;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.net.wifi.WifiManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.webrtc.AudioSource;
import org.webrtc.AudioTrack;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.audio.JavaAudioDeviceModule;

import java.io.IOException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.TimeUnit;

public final class CallKeepAliveService extends Service {
    public static final String ACTION_START = "com.toyota.meeting.START";
    public static final String ACTION_STOP = "com.toyota.meeting.STOP";
    public static final String ACTION_SET_MUTED = "com.toyota.meeting.SET_MUTED";
    public static final String ACTION_EVENT = "com.toyota.meeting.CALL_EVENT";
    public static final String EXTRA_SERVER_URL = "server_url";
    public static final String EXTRA_ROOM_CODE = "room_code";
    public static final String EXTRA_MUTED = "muted";

    private static final String CHANNEL_ID = "meeting_call";
    private static final int NOTIFICATION_ID = 1;
    private static final int RECONNECT_DELAY_MS = 1500;
    private static boolean webRtcInitialized;

    private final OkHttpClient httpClient = new OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .build();
    private final ArrayDeque<IceCandidate> pendingCandidates = new ArrayDeque<>();

    private HandlerThread callThread;
    private Handler callHandler;
    private WebSocket webSocket;
    private long webSocketGeneration;
    private String serverUrl;
    private String roomCode;
    private boolean active;
    private boolean roomJoined;
    private boolean rtcConfigLoading;
    private boolean rtcConfigReady;
    private boolean remoteDescriptionSet;
    private boolean muted;

    private PeerConnectionFactory peerConnectionFactory;
    private JavaAudioDeviceModule audioDeviceModule;
    private PeerConnection peerConnection;
    private AudioSource audioSource;
    private AudioTrack localAudioTrack;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private AudioManager.OnAudioFocusChangeListener audioFocusListener;
    private int previousAudioMode;
    private boolean previousSpeakerphoneState;

    @Override
    public void onCreate() {
        super.onCreate();
        callThread = new HandlerThread("meeting-native-call");
        callThread.start();
        callHandler = new Handler(callThread.getLooper());

        PowerManager powerManager = getSystemService(PowerManager.class);
        wakeLock = powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "ToyotaMeeting::NativeCall"
        );
        wakeLock.setReferenceCounted(false);

        WifiManager wifiManager = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        if (wifiManager != null) {
            wifiLock = wifiManager.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "ToyotaMeeting::NativeCall");
            wifiLock.setReferenceCounted(false);
        }

        audioManager = getSystemService(AudioManager.class);
        previousAudioMode = audioManager.getMode();
        previousSpeakerphoneState = audioManager.isSpeakerphoneOn();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            callHandler.post(() -> finishCall(true, "通话已结束"));
            return START_NOT_STICKY;
        }
        if (ACTION_SET_MUTED.equals(action)) {
            if (!active) {
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            boolean newMuted = intent.getBooleanExtra(EXTRA_MUTED, false);
            callHandler.post(() -> setMuted(newMuted));
            return START_NOT_STICKY;
        }
        if (active) return START_NOT_STICKY;
        if (!ACTION_START.equals(action)) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        serverUrl = intent.getStringExtra(EXTRA_SERVER_URL);
        roomCode = intent.getStringExtra(EXTRA_ROOM_CODE);
        if (serverUrl == null || roomCode == null) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        try {
            startForegroundCallNotification();
            if (!wakeLock.isHeld()) wakeLock.acquire();
            if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
            requestAudioFocus();
        } catch (RuntimeException error) {
            publishEvent("error", "无法启动后台通话服务");
            stopSelf(startId);
            return START_NOT_STICKY;
        }

        active = true;
        publishEvent("status", "正在连接会议服务");
        callHandler.post(this::connectWebSocket);
        return START_NOT_STICKY;
    }

    private void startForegroundCallNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(new NotificationChannel(
                CHANNEL_ID,
                "会议通话",
                NotificationManager.IMPORTANCE_LOW
            ));
        }

        PendingIntent openApp = PendingIntent.getActivity(
            this,
            0,
            new Intent(this, MainActivity.class),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        PendingIntent endCall = PendingIntent.getService(
            this,
            1,
            new Intent(this, CallKeepAliveService.class).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Notification notification = new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("会议通话进行中")
            .setContentText("通话音频由原生前台服务处理")
            .setCategory(Notification.CATEGORY_CALL)
            .setOngoing(true)
            .setContentIntent(openApp)
            .addAction(new Notification.Action.Builder(
                android.R.drawable.ic_menu_close_clear_cancel,
                "结束通话",
                endCall
            ).build())
            .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                    | ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void requestAudioFocus() {
        audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
        audioManager.setSpeakerphoneOn(true);
        audioFocusListener = change -> {
            if (change == AudioManager.AUDIOFOCUS_LOSS
                || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                publishEvent("status", "音频被其他应用占用");
            }
        };
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener(audioFocusListener)
                .build();
            audioManager.requestAudioFocus(audioFocusRequest);
        } else {
            audioManager.requestAudioFocus(
                audioFocusListener,
                AudioManager.STREAM_VOICE_CALL,
                AudioManager.AUDIOFOCUS_GAIN
            );
        }
    }

    private void connectWebSocket() {
        if (!active) return;
        publishEvent("status", "正在连接会议服务");
        String socketUrl = Uri.parse(serverUrl)
            .buildUpon()
            .scheme("wss")
            .encodedPath("/ws")
            .clearQuery()
            .fragment(null)
            .build()
            .toString();
        long generation = ++webSocketGeneration;
        Request request = new Request.Builder().url(socketUrl).build();
        webSocket = httpClient.newWebSocket(request, new WebSocketListener() {
            @Override
            public void onOpen(WebSocket socket, Response response) {
                callHandler.post(() -> {
                    if (!isCurrentSocket(generation)) {
                        socket.close(1000, "superseded");
                        return;
                    }
                    try {
                        JSONObject join = new JSONObject()
                            .put("type", roomJoined ? "rejoin" : "join")
                            .put("code", roomCode);
                        socket.send(join.toString());
                    } catch (JSONException error) {
                        failCall("无法加入会议");
                    }
                });
            }

            @Override
            public void onMessage(WebSocket socket, String text) {
                callHandler.post(() -> {
                    if (isCurrentSocket(generation)) handleServerMessage(text);
                });
            }

            @Override
            public void onClosed(WebSocket socket, int code, String reason) {
                callHandler.post(() -> socketDisconnected(generation));
            }

            @Override
            public void onFailure(WebSocket socket, Throwable error, Response response) {
                callHandler.post(() -> socketDisconnected(generation));
            }
        });
    }

    private boolean isCurrentSocket(long generation) {
        return active && generation == webSocketGeneration;
    }

    private void socketDisconnected(long generation) {
        if (!isCurrentSocket(generation)) return;
        webSocket = null;
        publishEvent("status", "信令中断，正在重连");
        callHandler.postDelayed(() -> {
            if (active && webSocket == null) connectWebSocket();
        }, RECONNECT_DELAY_MS);
    }

    private void handleServerMessage(String raw) {
        try {
            JSONObject message = new JSONObject(raw);
            String type = message.optString("type");
            switch (type) {
                case "heartbeat":
                    break;
                case "room-joined":
                    roomJoined = true;
                    publishEvent("status", "等待对方加入");
                    if (!rtcConfigReady && !rtcConfigLoading) loadRtcConfig();
                    break;
                case "peer-joined":
                    publishEvent("status", "对方已加入，正在建立通话");
                    break;
                case "peer-left":
                    resetPeerConnection();
                    publishEvent("peer-left", "对方已离开");
                    break;
                case "signal":
                    JSONObject data = message.optJSONObject("data");
                    if (data == null) throw new JSONException("Missing signal data");
                    if (!rtcConfigReady || peerConnection == null) {
                        pendingSignals.offer(data);
                    } else {
                        handleSignal(data);
                    }
                    break;
                case "error":
                    failCall(message.optString("message", "会议连接失败"));
                    break;
                case "left":
                    finishCall(true, "通话已结束");
                    break;
                default:
                    break;
            }
        } catch (JSONException error) {
            failCall("会议服务返回了无效消息");
        }
    }

    private final ArrayDeque<JSONObject> pendingSignals = new ArrayDeque<>();

    private void loadRtcConfig() {
        rtcConfigLoading = true;
        String configUrl = Uri.parse(serverUrl)
            .buildUpon()
            .encodedPath("/api/rtc-config")
            .clearQuery()
            .fragment(null)
            .build()
            .toString();
        Request request = new Request.Builder().url(configUrl).get().build();
        httpClient.newCall(request).enqueue(new Callback() {
            @Override
            public void onFailure(Call call, IOException error) {
                callHandler.post(() -> failCall("无法加载通话网络配置"));
            }

            @Override
            public void onResponse(Call call, Response response) {
                try (Response closeableResponse = response) {
                    if (!closeableResponse.isSuccessful() || closeableResponse.body() == null) {
                        callHandler.post(() -> failCall("无法加载通话网络配置"));
                        return;
                    }
                    JSONObject json = new JSONObject(closeableResponse.body().string());
                    callHandler.post(() -> {
                        try {
                            configurePeerConnection(json);
                        } catch (JSONException | RuntimeException error) {
                            failCall("通话网络配置无效");
                        }
                    });
                } catch (IOException | JSONException error) {
                    callHandler.post(() -> failCall("无法读取通话网络配置"));
                }
            }
        });
    }

    private void configurePeerConnection(JSONObject config) throws JSONException {
        if (!active) return;
        rtcConfigLoading = false;
        List<PeerConnection.IceServer> iceServers = new ArrayList<>();
        JSONArray configuredServers = config.optJSONArray("iceServers");
        if (configuredServers != null) {
            for (int i = 0; i < configuredServers.length(); i++) {
                JSONObject entry = configuredServers.optJSONObject(i);
                if (entry == null) continue;
                Object rawUrls = entry.opt("urls");
                List<String> urls = new ArrayList<>();
                if (rawUrls instanceof String) {
                    urls.add((String) rawUrls);
                } else if (rawUrls instanceof JSONArray) {
                    JSONArray values = (JSONArray) rawUrls;
                    for (int j = 0; j < values.length(); j++) urls.add(values.getString(j));
                }
                if (urls.isEmpty()) continue;

                PeerConnection.IceServer.Builder builder = PeerConnection.IceServer.builder(urls);
                if (entry.has("username")) builder.setUsername(entry.optString("username"));
                if (entry.has("credential")) builder.setPassword(entry.optString("credential"));
                iceServers.add(builder.createIceServer());
            }
        }
        if (iceServers.isEmpty()) throw new JSONException("No ICE servers configured");

        try {
            synchronized (CallKeepAliveService.class) {
                if (!webRtcInitialized) {
                    PeerConnectionFactory.initialize(
                        PeerConnectionFactory.InitializationOptions.builder(getApplicationContext())
                            .createInitializationOptions()
                    );
                    webRtcInitialized = true;
                }
            }
            audioDeviceModule = JavaAudioDeviceModule.builder(getApplicationContext())
                .setUseHardwareAcousticEchoCanceler(true)
                .setUseHardwareNoiseSuppressor(true)
                .createAudioDeviceModule();
            peerConnectionFactory = PeerConnectionFactory.builder()
                .setAudioDeviceModule(audioDeviceModule)
                .createPeerConnectionFactory();
        } catch (RuntimeException | LinkageError error) {
            failCall("无法初始化原生音频通话");
            return;
        }
        configuredIceServers = iceServers;
        rtcConfigReady = true;
        createPeerConnection();
        if (!active) return;
        publishEvent("status", "等待对方加入");
        while (!pendingSignals.isEmpty()) handleSignal(pendingSignals.removeFirst());
    }

    private void createPeerConnection() {
        if (!active || !rtcConfigReady || peerConnection != null) return;
        List<PeerConnection.IceServer> iceServers = getIceServersFromLastConfig();
        PeerConnection.RTCConfiguration configuration = new PeerConnection.RTCConfiguration(iceServers);
        configuration.iceCandidatePoolSize = 10;
        configuration.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
        peerConnection = peerConnectionFactory.createPeerConnection(configuration, new PeerConnection.Observer() {
            @Override
            public void onSignalingChange(PeerConnection.SignalingState state) { }

            @Override
            public void onIceConnectionChange(PeerConnection.IceConnectionState state) {
                callHandler.post(() -> {
                    if (state == PeerConnection.IceConnectionState.CONNECTED
                        || state == PeerConnection.IceConnectionState.COMPLETED) {
                        publishEvent("connected", "通话正常");
                    } else if (state == PeerConnection.IceConnectionState.DISCONNECTED
                        || state == PeerConnection.IceConnectionState.FAILED) {
                        publishEvent("status", "网络中断，正在恢复");
                    }
                });
            }

            @Override
            public void onIceConnectionReceivingChange(boolean receiving) { }

            @Override
            public void onIceGatheringChange(PeerConnection.IceGatheringState state) { }

            @Override
            public void onIceCandidate(IceCandidate candidate) {
                callHandler.post(() -> sendCandidate(candidate));
            }

            @Override
            public void onIceCandidatesRemoved(IceCandidate[] candidates) { }

            @Override
            public void onAddStream(org.webrtc.MediaStream stream) { }

            @Override
            public void onRemoveStream(org.webrtc.MediaStream stream) { }

            @Override
            public void onDataChannel(org.webrtc.DataChannel channel) { }

            @Override
            public void onRenegotiationNeeded() { }

            @Override
            public void onAddTrack(org.webrtc.RtpReceiver receiver, org.webrtc.MediaStream[] streams) {
                if (receiver.track() instanceof AudioTrack) {
                    ((AudioTrack) receiver.track()).setEnabled(true);
                }
            }
        });
        if (peerConnection == null) {
            failCall("无法创建媒体连接");
            return;
        }

        MediaConstraints audioConstraints = new MediaConstraints();
        audioConstraints.mandatory.add(
            new MediaConstraints.KeyValuePair("googEchoCancellation", "true")
        );
        audioConstraints.mandatory.add(
            new MediaConstraints.KeyValuePair("googNoiseSuppression", "true")
        );
        audioSource = peerConnectionFactory.createAudioSource(audioConstraints);
        localAudioTrack = peerConnectionFactory.createAudioTrack("meeting-audio", audioSource);
        localAudioTrack.setEnabled(!muted);
        peerConnection.addTrack(localAudioTrack, Collections.singletonList("meeting-stream"));
    }

    private List<PeerConnection.IceServer> configuredIceServers = Collections.emptyList();

    private List<PeerConnection.IceServer> getIceServersFromLastConfig() {
        return configuredIceServers;
    }

    private void handleSignal(JSONObject data) {
        if (!active) return;
        if (peerConnection == null) createPeerConnection();
        if (peerConnection == null) return;
        try {
            JSONObject description = data.optJSONObject("description");
            if (description != null) {
                SessionDescription.Type type = SessionDescription.Type.fromCanonicalForm(
                    description.getString("type")
                );
                SessionDescription sessionDescription = new SessionDescription(
                    type,
                    description.getString("sdp")
                );
                peerConnection.setRemoteDescription(new SdpObserverAdapter() {
                    @Override
                    public void onSetSuccess() {
                        callHandler.post(() -> {
                            remoteDescriptionSet = true;
                            drainCandidates();
                            if (type == SessionDescription.Type.OFFER) createAnswer();
                        });
                    }

                    @Override
                    public void onSetFailure(String error) {
                        callHandler.post(() -> failCall("媒体协商失败"));
                    }
                }, sessionDescription);
                return;
            }

            JSONObject candidateJson = data.optJSONObject("candidate");
            if (candidateJson == null) return;
            IceCandidate candidate = new IceCandidate(
                candidateJson.optString("sdpMid", ""),
                candidateJson.optInt("sdpMLineIndex", 0),
                candidateJson.getString("candidate")
            );
            if (remoteDescriptionSet) peerConnection.addIceCandidate(candidate);
            else pendingCandidates.offer(candidate);
        } catch (JSONException | IllegalStateException error) {
            failCall("收到无效的媒体协商数据");
        }
    }

    private void createAnswer() {
        if (peerConnection == null || !active) return;
        peerConnection.createAnswer(new SdpObserverAdapter() {
            @Override
            public void onCreateSuccess(SessionDescription answer) {
                callHandler.post(() -> {
                    if (peerConnection == null || !active) return;
                    peerConnection.setLocalDescription(new SdpObserverAdapter() {
                        @Override
                        public void onSetSuccess() {
                            callHandler.post(() -> sendDescription(answer));
                        }

                        @Override
                        public void onSetFailure(String error) {
                            callHandler.post(() -> failCall("无法启动音频通话"));
                        }
                    }, answer);
                });
            }

            @Override
            public void onCreateFailure(String error) {
                callHandler.post(() -> failCall("无法创建音频应答"));
            }
        }, new MediaConstraints());
    }

    private void sendDescription(SessionDescription description) {
        try {
            JSONObject data = new JSONObject()
                .put("description", new JSONObject()
                    .put("type", description.type.canonicalForm())
                    .put("sdp", description.description));
            sendSignal(data);
        } catch (JSONException error) {
            failCall("无法发送媒体协商数据");
        }
    }

    private void sendCandidate(IceCandidate candidate) {
        try {
            JSONObject data = new JSONObject()
                .put("candidate", new JSONObject()
                    .put("sdpMid", candidate.sdpMid)
                    .put("sdpMLineIndex", candidate.sdpMLineIndex)
                    .put("candidate", candidate.sdp));
            sendSignal(data);
        } catch (JSONException error) {
            failCall("无法发送网络候选地址");
        }
    }

    private void sendSignal(JSONObject data) throws JSONException {
        JSONObject message = new JSONObject()
            .put("type", "signal")
            .put("data", data);
        sendMessage(message);
    }

    private void sendMessage(JSONObject message) {
        if (webSocket != null) webSocket.send(message.toString());
    }

    private void drainCandidates() {
        while (peerConnection != null && !pendingCandidates.isEmpty()) {
            peerConnection.addIceCandidate(pendingCandidates.removeFirst());
        }
    }

    private void resetPeerConnection() {
        remoteDescriptionSet = false;
        pendingCandidates.clear();
        pendingSignals.clear();
        if (peerConnection != null) {
            peerConnection.close();
            peerConnection.dispose();
            peerConnection = null;
        }
        if (localAudioTrack != null) {
            localAudioTrack.dispose();
            localAudioTrack = null;
        }
        if (audioSource != null) {
            audioSource.dispose();
            audioSource = null;
        }
    }

    private void setMuted(boolean value) {
        muted = value;
        if (localAudioTrack != null) localAudioTrack.setEnabled(!muted);
        if (audioDeviceModule != null) audioDeviceModule.setMicrophoneMute(muted);
    }

    private void failCall(String message) {
        if (!active) return;
        publishEvent("error", message);
        finishCall(false, message);
    }

    private void finishCall(boolean notifyEnded, String message) {
        if (!active) {
            stopSelf();
            return;
        }
        active = false;
        webSocketGeneration += 1;
        WebSocket currentSocket = webSocket;
        webSocket = null;
        if (currentSocket != null) {
            currentSocket.send("{\"type\":\"leave\"}");
            currentSocket.close(1000, "call ended");
        }
        resetPeerConnection();
        if (peerConnectionFactory != null) {
            peerConnectionFactory.dispose();
            peerConnectionFactory = null;
        }
        if (audioDeviceModule != null) {
            audioDeviceModule.release();
            audioDeviceModule = null;
        }
        releaseAudioFocus();
        if (notifyEnded) publishEvent("ended", message);
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void releaseAudioFocus() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
            audioManager.abandonAudioFocusRequest(audioFocusRequest);
            audioFocusRequest = null;
        } else if (audioFocusListener != null) {
            audioManager.abandonAudioFocus(audioFocusListener);
        }
        audioFocusListener = null;
        audioManager.setMode(previousAudioMode);
        audioManager.setSpeakerphoneOn(previousSpeakerphoneState);
    }

    private void publishEvent(String type, String message) {
        Intent event = new Intent(ACTION_EVENT)
            .setPackage(getPackageName())
            .putExtra("type", type)
            .putExtra("message", message);
        sendBroadcast(event);
    }

    @Override
    public void onDestroy() {
        active = false;
        webSocketGeneration += 1;
        if (webSocket != null) {
            webSocket.send("{\"type\":\"leave\"}");
            webSocket.close(1000, "service stopped");
            webSocket = null;
        }
        httpClient.dispatcher().cancelAll();
        httpClient.connectionPool().evictAll();
        httpClient.dispatcher().executorService().shutdown();
        resetPeerConnection();
        if (peerConnectionFactory != null) peerConnectionFactory.dispose();
        if (audioDeviceModule != null) audioDeviceModule.release();
        releaseAudioFocus();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        if (callThread != null) callThread.quitSafely();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private abstract static class SdpObserverAdapter implements SdpObserver {
        @Override
        public void onCreateSuccess(SessionDescription description) { }

        @Override
        public void onSetSuccess() { }

        @Override
        public void onCreateFailure(String error) { }

        @Override
        public void onSetFailure(String error) { }
    }
}
