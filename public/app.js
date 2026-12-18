const lobby = document.querySelector("#lobby");
const meeting = document.querySelector("#meeting");
const lobbyStatus = document.querySelector("#lobbyStatus");
const joinForm = document.querySelector("#joinForm");
const codeInput = document.querySelector("#codeInput");
const copyCode = document.querySelector("#copyCode");
const inviteLinkButton = document.querySelector("#inviteLinkButton");
const inviteLinkText = document.querySelector("#inviteLinkText");
const localVideo = document.querySelector("#localVideo");
const remoteVideo = document.querySelector("#remoteVideo");
const pipVideo = document.querySelector("#pipVideo");
const remotePlaceholder = document.querySelector("#remotePlaceholder");
const localPlaceholder = document.querySelector("#localPlaceholder");
const muteButton = document.querySelector("#muteButton");
const muteText = document.querySelector("#muteText");
const muteIcon = document.querySelector("#muteIcon");
const screenButton = document.querySelector("#screenButton");
const screenText = document.querySelector("#screenText");
const pipButton = document.querySelector("#pipButton");
const pipText = document.querySelector("#pipText");
const leaveButton = document.querySelector("#leaveButton");
const connectionDot = document.querySelector("#connectionDot");
const connectionText = document.querySelector("#connectionText");

let socket;
let peerConnection;
let localStream;
let screenTrack;
let role;
let reconnectTimer;
let heartbeatTimer;
let lastServerHeartbeatAt = 0;
let reconnectAttempt = 0;
let pendingJoinCode;
let hasLeft = false;
let remoteDescriptionSet = false;
let roomJoined = false;
let pendingIceCandidates = [];
let pendingSignalData = [];
let peerIsPresent = false;
let nativeMuted = false;
let pipCanvas;
let pipContext;
let pipStream;
let pipFrameTimer;
let seatToken = sessionStorage.getItem("seatToken");
let seatCode = sessionStorage.getItem("seatCode");
let isSeatMode = new URLSearchParams(location.search).get("mode") === "seat";
let clientId = sessionStorage.getItem("meetingClientId");
if (!clientId) {
  clientId = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  sessionStorage.setItem("meetingClientId", clientId);
}

const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;

let rtcConfig = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" }
  ],
  iceCandidatePoolSize: 10
};

function setLobbyStatus(message) {
  lobbyStatus.textContent = message;
}

function setConnection(status, text) {
  connectionDot.className = status || "";
  connectionText.textContent = text;
  drawPictureInPictureFrame();
}

function normalizeCode(value) {
  return value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
}

codeInput.addEventListener("input", () => {
  codeInput.value = normalizeCode(codeInput.value);
});

function connectSocket(joinCode) {
  pendingJoinCode = joinCode || pendingJoinCode;
  if (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState)) return;
  clearTimeout(reconnectTimer);

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const connection = new WebSocket(`${protocol}//${location.host}/ws`);
  socket = connection;

  connection.addEventListener("open", () => {
    if (socket !== connection) {
      connection.close();
      return;
    }
    clearTimeout(reconnectTimer);
    reconnectAttempt = 0;
    lastServerHeartbeatAt = Date.now();
    setConnection("", "连接中");

    clearInterval(heartbeatTimer);
    connection.send(JSON.stringify({ type: "heartbeat" }));
    heartbeatTimer = setInterval(heartbeatTick, HEARTBEAT_INTERVAL_MS);

    if (isSeatMode) {
      role = "seat";
      connection.send(JSON.stringify({ type: "seat", code: seatCode, token: seatToken }));
    } else if (pendingJoinCode) {
      connection.send(JSON.stringify({
        type: roomJoined ? "rejoin" : "join",
        code: pendingJoinCode,
        clientId
      }));
    }
  });

  connection.addEventListener("message", async (event) => {
    if (socket !== connection) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    if (message.type === "heartbeat") {
      lastServerHeartbeatAt = Date.now();
      return;
    }

    if (message.type === "room-created") {
      role = "caller";
      enterMeeting(message.code);
    } else if (message.type === "room-joined") {
      roomJoined = true;
      role = message.role === "seat" ? "seat" : "callee";
      if (meeting.hidden) {
        enterMeeting(message.code);
      } else {
        setConnection("", "信令已恢复，正在恢复通话");
        if (role === "seat" && peerIsPresent) attemptIceRestart();
      }
    } else if (message.type === "peer-joined") {
      peerIsPresent = true;
      remotePlaceholder.querySelector("p").textContent = "对方已加入";
      if (role === "seat" && localStream) attemptIceRestart();
    } else if (message.type === "peer-left") {
      peerIsPresent = false;
      remotePlaceholder.classList.remove("hidden");
      remotePlaceholder.querySelector("p").textContent = "对方已离开";
      remoteVideo.srcObject = null;
      localPlaceholder.classList.remove("hidden");
      remotePlaceholder.classList.remove("hidden");
      remotePlaceholder.querySelector("p").textContent = "对方未共享屏幕";
      screenText.textContent = "共享屏幕";
      screenButton.classList.remove("active");
      setConnection("failed", "对方已离开");
      resetPeerConnection();
    } else if (message.type === "signal") {
      await handleSignal(message.data, connection);
    } else if (message.type === "error") {
      setLobbyStatus(message.message);
      hasLeft = true;
      socket.close();
    } else if (message.type === "left") {
      returnLobby();
    }
  });

  connection.addEventListener("close", () => {
    if (socket !== connection) return;
    clearInterval(heartbeatTimer);
    if (hasLeft) return;
    setConnection("failed", "网络中断，正在重连");
    const delay = Math.min(1500 * (2 ** reconnectAttempt), 15_000);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => connectSocket(pendingJoinCode), delay);
  });

  connection.addEventListener("error", () => {
    if (socket !== connection) return;
    setConnection("failed", "连接失败");
  });
}

function heartbeatTick() {
  const connection = socket;
  if (!connection || connection.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastServerHeartbeatAt > HEARTBEAT_TIMEOUT_MS) {
    connection.close();
    return;
  }
  connection.send(JSON.stringify({ type: "heartbeat" }));
}

// Keeps the web call alive while the page is in the background on Android Chrome:
// a Worker ticker (not throttled like page timers), a Web Lock (prevents tab freezing),
// a screen wake lock while visible, and a media session (shows a notification).
let tickerWorker;
let wakeLockSentinel;
let releaseWebLock;
let silentAudio;

// One second of 8 kHz silence as a WAV file, looped so Chrome treats the page as playing audio.
function silentWavUrl() {
  const samples = 8000;
  const buffer = new ArrayBuffer(44 + samples);
  const view = new DataView(buffer);
  const write = (offset, text) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  write(36, "data");
  view.setUint32(40, samples, true);
  // Chrome ignores digital silence, so use a 25 Hz +-1 LSB wave: below hearing, but not silent.
  const pcm = new Uint8Array(buffer, 44);
  for (let i = 0; i < samples; i++) pcm[i] = 128 + (Math.floor(i / 160) % 2 ? 1 : -1);
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

function stopSilentAudio() {
  if (!silentAudio) return;
  silentAudio.pause();
  URL.revokeObjectURL(silentAudio.src);
  silentAudio = undefined;
}

function startSilentAudio() {
  if (silentAudio) return;
  try {
    silentAudio = new Audio(silentWavUrl());
    silentAudio.loop = true;
    silentAudio.volume = 0.01;
    silentAudio.play().catch(() => { silentAudio = undefined; });
  } catch {
    silentAudio = undefined;
  }
}

async function requestScreenWakeLock() {
  try {
    if (!navigator.wakeLock || wakeLockSentinel || document.visibilityState !== "visible") return;
    wakeLockSentinel = await navigator.wakeLock.request("screen");
    wakeLockSentinel.addEventListener("release", () => { wakeLockSentinel = null; });
  } catch {
    wakeLockSentinel = null;
  }
}

function startBackgroundKeepAlive() {
  if (!tickerWorker && typeof Worker === "function") {
    try {
      const url = URL.createObjectURL(new Blob(
        [`setInterval(() => postMessage(0), ${HEARTBEAT_INTERVAL_MS});`],
        { type: "text/javascript" }
      ));
      tickerWorker = new Worker(url);
      URL.revokeObjectURL(url);
      tickerWorker.onmessage = heartbeatTick;
    } catch {
      tickerWorker = undefined;
    }
  }
  if (!releaseWebLock && navigator.locks?.request) {
    navigator.locks.request("meeting-call", () => new Promise((resolve) => { releaseWebLock = resolve; }))
      .catch(() => {});
  }
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: "通话中", artist: "会议" });
      navigator.mediaSession.playbackState = "playing";
    } catch {
      // Media Session is optional.
    }
  }
  startSilentAudio();
  void requestScreenWakeLock();
}

function stopBackgroundKeepAlive() {
  stopSilentAudio();
  if (tickerWorker) tickerWorker.terminate();
  tickerWorker = undefined;
  if (releaseWebLock) releaseWebLock();
  releaseWebLock = undefined;
  if (wakeLockSentinel) wakeLockSentinel.release().catch(() => {});
  wakeLockSentinel = null;
  if ("mediaSession" in navigator) {
    try { navigator.mediaSession.playbackState = "none"; } catch { /* optional */ }
  }
}

async function enterMeeting(code) {
  pendingJoinCode = code;
  lobby.hidden = true;
  meeting.hidden = false;
  copyCode.textContent = code;
  inviteLinkButton.hidden = Boolean(window.AndroidMeeting && !isSeatMode);
  setConnection("", "连接会议服务中");
  if (window.AndroidMeeting && isSeatMode) window.AndroidMeeting.setCallActive(true);
  if (!window.AndroidMeeting || isSeatMode) {
    startPictureInPicturePreview();
    startBackgroundKeepAlive();
  }

  try {
    const configResponse = await fetch("/api/rtc-config", { cache: "no-store" });
    if (!configResponse.ok) throw new Error("无法加载通话网络配置");
    rtcConfig = await configResponse.json();
  } catch {
    if (window.AndroidMeeting && isSeatMode) window.AndroidMeeting.setCallActive(false);
    setConnection("failed", "无法连接会议服务");
    return;
  }

  setConnection("", "获取麦克风权限中");
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });
    setConnection("", "等待对方加入");
    createPeerConnection();
    for (const pendingSignal of pendingSignalData.splice(0)) {
      await handleSignal(pendingSignal.data, pendingSignal.signalingSocket);
    }
    if (role === "seat" && peerIsPresent) attemptIceRestart();
  } catch (error) {
    if (window.AndroidMeeting && isSeatMode) window.AndroidMeeting.setCallActive(false);
    setConnection("failed", "无法使用麦克风");
    lobbyStatus.textContent = "请允许麦克风权限，并使用 HTTPS 或 localhost";
  }
}

function createPeerConnection() {
  if (peerConnection) peerConnection.close();
  const connection = new RTCPeerConnection(rtcConfig);
  peerConnection = connection;
  remoteDescriptionSet = false;
  pendingIceCandidates = [];

  for (const track of localStream.getTracks()) {
    connection.addTrack(track, localStream);
  }
  connection.addTransceiver("video", { direction: "sendrecv" });

  connection.onicecandidate = ({ candidate }) => {
    if (
      peerConnection === connection &&
      candidate &&
      socket?.readyState === WebSocket.OPEN
    ) {
      socket.send(JSON.stringify({ type: "signal", data: { candidate } }));
    }
  };

  connection.ontrack = (event) => {
    if (peerConnection !== connection) return;
    remoteVideo.srcObject = event.streams[0];
    if (event.track.kind === "video") {
      const updateRemoteVideo = () => {
        const isSharing = event.track.readyState === "live" && !event.track.muted;
        remotePlaceholder.classList.toggle("hidden", isSharing);
      };
      event.track.onunmute = updateRemoteVideo;
      event.track.onmute = updateRemoteVideo;
      event.track.onended = updateRemoteVideo;
      updateRemoteVideo();
    }
    setConnection("", "音频已连接");
  };

  connection.onconnectionstatechange = () => {
    if (peerConnection !== connection) return;
    if (connection.connectionState === "connected") {
      setConnection("connected", "通话正常");
    } else if (connection.connectionState === "disconnected") {
      setConnection("failed", "网络短暂中断，正在恢复");
      attemptIceRestart();
    } else if (connection.connectionState === "failed") {
      setConnection("failed", "连接失败，正在重建");
      attemptIceRestart();
    }
  };

  connection.oniceconnectionstatechange = () => {
    if (peerConnection !== connection) return;
    if (connection.iceConnectionState === "connected") {
      setConnection("connected", "通话正常");
    } else if (connection.iceConnectionState === "disconnected") {
      setConnection("failed", "网络短暂中断");
    }
  };
}

async function makeOffer(iceRestart = false) {
  if (!localStream || !socket || socket.readyState !== WebSocket.OPEN) return;
  if (!peerConnection) createPeerConnection();
  const connection = peerConnection;
  const signalingSocket = socket;
  try {
    if (connection.signalingState !== "stable") {
      await connection.setLocalDescription({ type: "rollback" });
    }
    const offer = await connection.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
      iceRestart
    });
    await connection.setLocalDescription(offer);
    if (
      peerConnection !== connection ||
      socket !== signalingSocket ||
      signalingSocket.readyState !== WebSocket.OPEN
    ) {
      if (connection.signalingState !== "stable") {
        await connection.setLocalDescription({ type: "rollback" });
      }
      return;
    }
    signalingSocket.send(JSON.stringify({
      type: "signal",
      data: { description: connection.localDescription }
    }));
  } catch (error) {
    setConnection("failed", "无法创建通话");
  }
}

async function handleSignal(data, signalingSocket = socket) {
  if (!localStream) {
    pendingSignalData.push({ data, signalingSocket });
    return;
  }
  if (
    signalingSocket !== socket ||
    signalingSocket?.readyState !== WebSocket.OPEN
  ) return;
  if (!peerConnection) createPeerConnection();

  if (data.description) {
    await peerConnection.setRemoteDescription(new RTCSessionDescription(data.description));
    if (signalingSocket !== socket) return;
    remoteDescriptionSet = true;
    for (const candidate of pendingIceCandidates) {
      await peerConnection.addIceCandidate(candidate);
      if (signalingSocket !== socket) return;
    }
    pendingIceCandidates = [];
    if (data.description.type === "offer") {
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      if (
        signalingSocket !== socket ||
        signalingSocket.readyState !== WebSocket.OPEN
      ) return;
      signalingSocket.send(JSON.stringify({
        type: "signal",
        data: { description: peerConnection.localDescription }
      }));
    }
  } else if (data.candidate) {
    try {
      const candidate = new RTCIceCandidate(data.candidate);
      if (remoteDescriptionSet) {
        await peerConnection.addIceCandidate(candidate);
        if (signalingSocket !== socket) return;
      } else {
        pendingIceCandidates.push(candidate);
      }
    } catch {
      setConnection("failed", "网络协商失败，请重新加入");
    }
  }
}

let iceRestartPending = false;
async function attemptIceRestart() {
  if (
    iceRestartPending ||
    role !== "seat" ||
    !peerConnection ||
    !socket ||
    socket.readyState !== WebSocket.OPEN
  ) return;
  iceRestartPending = true;
  try {
    await makeOffer(true);
  } finally {
    setTimeout(() => { iceRestartPending = false; }, 5000);
  }
}

function resetPeerConnection() {
  if (peerConnection) peerConnection.close();
  peerConnection = null;
  remoteDescriptionSet = false;
  if (role === "seat") setTimeout(makeOffer, 1000);
}

function resumeConnection() {
  if (window.AndroidMeeting && !isSeatMode) return;
  if (hasLeft || meeting.hidden) return;
  if (
    socket?.readyState === WebSocket.OPEN &&
    Date.now() - lastServerHeartbeatAt > HEARTBEAT_TIMEOUT_MS
  ) {
    socket.close();
    return;
  }
  if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
    connectSocket(pendingJoinCode);
    return;
  }
  if (
    role === "seat" &&
    peerConnection &&
    ["disconnected", "failed"].includes(peerConnection.connectionState)
  ) {
    attemptIceRestart();
  }
}

function enterNativeMeeting(code) {
  pendingJoinCode = code;
  lobby.hidden = true;
  meeting.hidden = false;
  copyCode.textContent = code;
  localPlaceholder.querySelector("p").textContent = "Android 原生音频通话";
  remotePlaceholder.querySelector("p").textContent = "Android 版仅支持音频通话";
  screenButton.hidden = true;
  nativeMuted = false;
  muteButton.classList.remove("active");
  muteText.textContent = "静音";
  muteIcon.textContent = "麦";
  setConnection("", "正在连接会议");
}

function startPictureInPicturePreview() {
  if (pipStream) return;
  pipCanvas = document.createElement("canvas");
  pipCanvas.width = 640;
  pipCanvas.height = 360;
  if (typeof pipCanvas.captureStream !== "function") {
    pipButton.disabled = true;
    pipButton.title = "此浏览器不支持画中画预览";
    return;
  }
  pipContext = pipCanvas.getContext("2d");
  if (!pipContext) {
    pipButton.disabled = true;
    pipButton.title = "浏览器无法创建画中画预览";
    return;
  }
  try {
    pipStream = pipCanvas.captureStream(1);
  } catch {
    pipButton.disabled = true;
    pipButton.title = "无法创建画中画预览";
    pipContext = null;
    pipCanvas = null;
    return;
  }
  pipVideo.srcObject = pipStream;
  drawPictureInPictureFrame();
  pipFrameTimer = window.setInterval(drawPictureInPictureFrame, 1000);
  pipButton.disabled = true;
  pipVideo.addEventListener("loadeddata", () => { pipButton.disabled = false; }, { once: true });
  pipVideo.play().catch(() => {
    stopPictureInPicturePreview();
    pipButton.disabled = true;
    pipButton.title = "浏览器无法播放画中画预览";
  });
}

function drawPictureInPictureFrame() {
  if (!pipContext) return;
  pipContext.fillStyle = "#0b1020";
  pipContext.fillRect(0, 0, pipCanvas.width, pipCanvas.height);
  pipContext.fillStyle = "#2563eb";
  pipContext.beginPath();
  pipContext.arc(90, 110, 42, 0, Math.PI * 2);
  pipContext.fill();
  pipContext.fillStyle = "#ffffff";
  pipContext.font = "700 30px system-ui, sans-serif";
  pipContext.fillText("在线会议", 155, 108);
  pipContext.font = "700 24px system-ui, sans-serif";
  pipContext.fillText(copyCode.textContent || pendingJoinCode || "", 155, 148);
  pipContext.fillStyle = "#cbd5e1";
  pipContext.font = "22px system-ui, sans-serif";
  pipContext.fillText(connectionText.textContent || "连接中", 60, 235);
  pipContext.fillText(
    muteButton.classList.contains("active") ? "麦克风已静音" : "麦克风已开启",
    60,
    285
  );
}

function stopPictureInPicturePreview() {
  clearInterval(pipFrameTimer);
  pipFrameTimer = null;
  if (document.pictureInPictureElement === pipVideo) {
    document.exitPictureInPicture().catch(() => {});
  }
  if (pipVideo.webkitPresentationMode === "picture-in-picture") {
    pipVideo.webkitSetPresentationMode("inline");
  }
  if (pipStream) pipStream.getTracks().forEach((track) => track.stop());
  pipStream = null;
  pipVideo.pause();
  pipVideo.srcObject = null;
  pipContext = null;
  pipCanvas = null;
}

window.onNativeMeetingEvent = (event) => {
  if (event.type === "error") {
    returnLobby();
    setLobbyStatus(event.message || "无法加入会议");
  } else if (event.type === "left") {
    returnLobby();
  } else if (event.type === "ended") {
    returnLobby();
  } else if (event.type === "connected") {
    setConnection("connected", "通话正常");
  } else if (event.type === "peer-left") {
    setConnection("failed", "对方已离开");
  } else if (event.type === "status") {
    setConnection("", event.message || "连接中");
  }
};

const supportsPiP = (
  document.pictureInPictureEnabled &&
  typeof pipVideo.requestPictureInPicture === "function"
) || typeof pipVideo.webkitSetPresentationMode === "function";
pipButton.hidden = !supportsPiP || (window.AndroidMeeting && !isSeatMode);
pipVideo.addEventListener("enterpictureinpicture", () => pipButton.classList.add("active"));
pipVideo.addEventListener("leavepictureinpicture", () => pipButton.classList.remove("active"));

pipButton.addEventListener("click", async () => {
  try {
    if (document.pictureInPictureElement === pipVideo) {
      await document.exitPictureInPicture();
    } else if (typeof pipVideo.requestPictureInPicture === "function") {
      await pipVideo.requestPictureInPicture();
    } else if (typeof pipVideo.webkitSetPresentationMode === "function") {
      pipVideo.webkitSetPresentationMode("picture-in-picture");
    }
  } catch {
    pipButton.title = "画中画不可用，请检查浏览器或系统设置";
    pipText.textContent = "不可用";
    window.setTimeout(() => {
      pipButton.title = "画中画";
      pipText.textContent = "画中画";
    }, 3000);
  }
});

inviteLinkButton.addEventListener("click", async () => {
  const inviteUrl = new URL("/", location.href);
  inviteUrl.searchParams.set("code", copyCode.textContent);
  const shareData = {
    title: "在线会议",
    text: `会议码：${copyCode.textContent}`,
    url: inviteUrl.href
  };

  try {
    if (typeof navigator.share === "function") {
      await navigator.share(shareData);
    } else {
      await navigator.clipboard.writeText(inviteUrl.href);
      inviteLinkText.textContent = "链接已复制";
      window.setTimeout(() => { inviteLinkText.textContent = "分享链接"; }, 2000);
    }
  } catch (error) {
    if (error.name === "AbortError") return;
    inviteLinkButton.title = "无法分享或复制链接，请复制地址栏中的链接";
    inviteLinkText.textContent = "分享失败";
    window.setTimeout(() => {
      inviteLinkButton.title = "分享会议链接";
      inviteLinkText.textContent = "分享链接";
    }, 3000);
  }
});

document.addEventListener("freeze", () => console.info("page frozen"));
document.addEventListener("resume", resumeConnection);
window.addEventListener("online", resumeConnection);
window.addEventListener("focus", resumeConnection);
window.addEventListener("pageshow", resumeConnection);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    resumeConnection();
    if (tickerWorker) void requestScreenWakeLock();
  }
});

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  offerInstallOnJoin();
  primeSilentAudio();
  const code = normalizeCode(codeInput.value);
  if (!code) {
    setLobbyStatus("请输入会议码");
    return;
  }
  hasLeft = false;
  role = "callee";
  pendingJoinCode = code;
  setLobbyStatus("");
  if (window.AndroidMeeting && !isSeatMode) {
    enterNativeMeeting(code);
    window.AndroidMeeting.joinMeeting(code);
    return;
  }
  connectSocket(code);
});

copyCode.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(copyCode.textContent);
    copyCode.title = "已复制";
  } catch {
    copyCode.title = "复制失败，请手动选择会议码";
  }
});

muteButton.addEventListener("click", () => {
  if (window.AndroidMeeting && !isSeatMode) {
    nativeMuted = !nativeMuted;
    window.AndroidMeeting.setMuted(nativeMuted);
    muteButton.classList.toggle("active", nativeMuted);
    muteText.textContent = nativeMuted ? "已静音" : "静音";
    muteIcon.textContent = nativeMuted ? "静" : "麦";
    return;
  }
  if (!localStream) return;
  const audioTrack = localStream.getAudioTracks()[0];
  if (!audioTrack) return;
  audioTrack.enabled = !audioTrack.enabled;
  muteButton.classList.toggle("active", !audioTrack.enabled);
  muteText.textContent = audioTrack.enabled ? "静音" : "已静音";
  muteIcon.textContent = audioTrack.enabled ? "麦" : "静";
});

screenButton.addEventListener("click", async () => {
  if (window.AndroidMeeting && !isSeatMode) return;
  if (screenTrack) {
    screenTrack.stop();
    return;
  }
  if (!peerConnection) {
    setConnection("failed", "音频尚未就绪");
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    setConnection("failed", "此浏览器不支持屏幕共享");
    return;
  }

  try {
    const displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15, max: 30 } },
      audio: false
    });
    screenTrack = displayStream.getVideoTracks()[0];
    if (!screenTrack) return;

    const videoSender = peerConnection.getTransceivers()
      .find((transceiver) => transceiver.receiver.track.kind === "video")?.sender;
    if (!videoSender) {
      screenTrack.stop();
      screenTrack = null;
      setConnection("failed", "屏幕共享通道不可用");
      return;
    }

    await videoSender.replaceTrack(screenTrack);
    localVideo.srcObject = new MediaStream([screenTrack]);
    localPlaceholder.classList.add("hidden");
    screenText.textContent = "停止共享";
    screenButton.classList.add("active");
    screenTrack.addEventListener("ended", stopScreenShare, { once: true });
  } catch (error) {
    if (error.name !== "NotAllowedError") {
      setConnection("failed", "无法共享屏幕");
    }
  }
});

async function stopScreenShare() {
  const track = screenTrack;
  screenTrack = null;
  if (track && peerConnection) {
    const videoSender = peerConnection.getTransceivers()
      .find((transceiver) => transceiver.receiver.track.kind === "video")?.sender;
    if (videoSender) await videoSender.replaceTrack(null);
  }
  if (track && track.readyState === "live") track.stop();
  localVideo.srcObject = null;
  localPlaceholder.classList.remove("hidden");
  screenText.textContent = "共享屏幕";
  screenButton.classList.remove("active");
}

leaveButton.addEventListener("click", () => {
  if (window.AndroidMeeting && !isSeatMode) {
    window.AndroidMeeting.leaveMeeting();
    returnLobby();
    return;
  }
  hasLeft = true;
  clearInterval(heartbeatTimer);
  clearTimeout(reconnectTimer);
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "leave" }));
  } else {
    returnLobby();
  }
});

function returnLobby() {
  clearInterval(heartbeatTimer);
  clearTimeout(reconnectTimer);
  stopPictureInPicturePreview();
  stopBackgroundKeepAlive();
  roomJoined = false;
  peerIsPresent = false;
  pendingSignalData = [];
  if (window.AndroidMeeting && isSeatMode) window.AndroidMeeting.setCallActive(false);
  if (peerConnection) peerConnection.close();
  peerConnection = null;
  if (screenTrack) screenTrack.stop();
  screenTrack = null;
  if (localStream) localStream.getTracks().forEach((track) => track.stop());
  localStream = null;
  localVideo.srcObject = null;
  remoteVideo.srcObject = null;
  pendingJoinCode = null;
  role = null;
  meeting.hidden = true;
  lobby.hidden = false;
  setLobbyStatus("");
  if (socket) socket.close();
  socket = null;
}

window.addEventListener("beforeunload", () => {
  if (window.AndroidMeeting && isSeatMode) window.AndroidMeeting.setCallActive(false);
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "leave" }));
  }
});

if (isSeatMode) {
  if (!seatToken || !seatCode) {
    location.replace("/seat.html");
  } else {
    hasLeft = false;
    pendingJoinCode = seatCode;
    connectSocket(seatCode);
  }
} else {
  const inviteCode = normalizeCode(new URLSearchParams(location.search).get("code") || "");
  if (inviteCode) codeInput.value = inviteCode;
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

// Add-to-home-screen prompt. Chrome only allows the native dialog after a tap, so the
// banner has a button, and joining a meeting (a tap) also asks once per page load.
const installBanner = document.querySelector("#installBanner");
const INSTALL_DISMISSED_KEY = "installDismissed";
let installPrompt;
let installAsked = false;

function installDismissed() {
  try { return localStorage.getItem(INSTALL_DISMISSED_KEY) === "1"; } catch { return false; }
}

function isInstalled() {
  return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

async function runInstallPrompt() {
  const promptEvent = installPrompt;
  if (!promptEvent) return;
  installPrompt = undefined;
  installBanner.hidden = true;
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice.outcome === "dismissed") localStorage.setItem(INSTALL_DISMISSED_KEY, "1");
  } catch {
    // The browser may refuse to show the prompt; nothing else to do.
  }
}

function offerInstallOnJoin() {
  if (installAsked || !installPrompt || installDismissed() || isInstalled()) return;
  installAsked = true;
  void runInstallPrompt();
}

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  if (window.AndroidMeeting || isInstalled() || installDismissed()) return;
  installPrompt = event;
  installBanner.hidden = false;
});

window.addEventListener("appinstalled", () => {
  installPrompt = undefined;
  installBanner.hidden = true;
});

document.querySelector("#installButton").addEventListener("click", () => void runInstallPrompt());
document.querySelector("#installDismiss").addEventListener("click", () => {
  installBanner.hidden = true;
  try { localStorage.setItem(INSTALL_DISMISSED_KEY, "1"); } catch { /* storage unavailable */ }
});

// iOS only lets audio start from a tap, and joining happens after a network round trip.
// Start the silent loop inside the join tap and drop it if the meeting never opens.
function primeSilentAudio() {
  if (window.AndroidMeeting) return;
  startSilentAudio();
  setTimeout(() => {
    if (meeting.hidden) stopSilentAudio();
  }, 10_000);
}

// Safari on iOS has no install prompt event: show how to add the site to the home screen.
function isIos() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

if (isIos() && !isInstalled() && !installDismissed() && !window.AndroidMeeting) {
  document.querySelector("#installText").textContent =
    "点浏览器底部的分享按钮，选择“添加到主屏幕”，切换应用时通话更稳定";
  document.querySelector("#installButton").hidden = true;
  installBanner.hidden = false;
}
