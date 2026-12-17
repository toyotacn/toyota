const lobby = document.querySelector("#lobby");
const meeting = document.querySelector("#meeting");
const lobbyStatus = document.querySelector("#lobbyStatus");
const joinForm = document.querySelector("#joinForm");
const codeInput = document.querySelector("#codeInput");
const copyCode = document.querySelector("#copyCode");
const localVideo = document.querySelector("#localVideo");
const remoteVideo = document.querySelector("#remoteVideo");
const remotePlaceholder = document.querySelector("#remotePlaceholder");
const localPlaceholder = document.querySelector("#localPlaceholder");
const muteButton = document.querySelector("#muteButton");
const muteText = document.querySelector("#muteText");
const muteIcon = document.querySelector("#muteIcon");
const screenButton = document.querySelector("#screenButton");
const screenText = document.querySelector("#screenText");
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
let pendingJoinCode;
let hasLeft = false;
let remoteDescriptionSet = false;
let roomJoined = false;
let pendingIceCandidates = [];
let seatToken = sessionStorage.getItem("seatToken");
let seatCode = sessionStorage.getItem("seatCode");
let isSeatMode = new URLSearchParams(location.search).get("mode") === "seat";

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
}

function normalizeCode(value) {
  return value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
}

codeInput.addEventListener("input", () => {
  codeInput.value = normalizeCode(codeInput.value);
});

function connectSocket(joinCode) {
  pendingJoinCode = joinCode || pendingJoinCode;
  if (socket && socket.readyState === WebSocket.OPEN) return;

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${location.host}/ws`);

  socket.addEventListener("open", () => {
    clearTimeout(reconnectTimer);
    setConnection("", "连接中");

    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "heartbeat" }));
      }
    }, 15_000);

    if (isSeatMode) {
      role = "seat";
      socket.send(JSON.stringify({ type: "seat", code: seatCode, token: seatToken }));
    } else if (pendingJoinCode) {
      socket.send(JSON.stringify({
        type: roomJoined ? "rejoin" : "join",
        code: pendingJoinCode
      }));
    }
  });

  socket.addEventListener("message", async (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }

    if (message.type === "heartbeat") return;

    if (message.type === "room-created") {
      role = "caller";
      enterMeeting(message.code);
    } else if (message.type === "room-joined") {
      roomJoined = true;
      role = message.role === "seat" ? "seat" : "callee";
      enterMeeting(message.code);
    } else if (message.type === "peer-joined") {
      remotePlaceholder.querySelector("p").textContent = "对方已加入";
      if (role === "seat") await makeOffer();
    } else if (message.type === "peer-left") {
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
      await handleSignal(message.data);
    } else if (message.type === "error") {
      setLobbyStatus(message.message);
      hasLeft = true;
      socket.close();
    } else if (message.type === "left") {
      returnLobby();
    }
  });

  socket.addEventListener("close", () => {
    clearInterval(heartbeatTimer);
    if (hasLeft) return;
    setConnection("failed", "网络中断，正在重连");
    reconnectTimer = setTimeout(() => connectSocket(pendingJoinCode), 1500);
  });

  socket.addEventListener("error", () => {
    setConnection("failed", "连接失败");
  });
}

async function enterMeeting(code) {
  pendingJoinCode = code;
  lobby.hidden = true;
  meeting.hidden = false;
  copyCode.textContent = code;
  setConnection("", "连接会议服务中");

  try {
    const configResponse = await fetch("/api/rtc-config", { cache: "no-store" });
    if (!configResponse.ok) throw new Error("无法加载通话网络配置");
    rtcConfig = await configResponse.json();
  } catch {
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
  } catch (error) {
    setConnection("failed", "无法使用麦克风");
    lobbyStatus.textContent = "请允许麦克风权限，并使用 HTTPS 或 localhost";
  }
}

function createPeerConnection() {
  if (peerConnection) peerConnection.close();
  peerConnection = new RTCPeerConnection(rtcConfig);
  remoteDescriptionSet = false;
  pendingIceCandidates = [];

  for (const track of localStream.getTracks()) {
    peerConnection.addTrack(track, localStream);
  }
  peerConnection.addTransceiver("video", { direction: "sendrecv" });

  peerConnection.onicecandidate = ({ candidate }) => {
    if (candidate && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "signal", data: { candidate } }));
    }
  };

  peerConnection.ontrack = (event) => {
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

  peerConnection.onconnectionstatechange = () => {
    if (peerConnection.connectionState === "connected") {
      setConnection("connected", "通话正常");
    } else if (peerConnection.connectionState === "disconnected") {
      setConnection("failed", "网络短暂中断，正在恢复");
      attemptIceRestart();
    } else if (peerConnection.connectionState === "failed") {
      setConnection("failed", "连接失败，正在重建");
      attemptIceRestart();
    }
  };

  peerConnection.oniceconnectionstatechange = () => {
    if (peerConnection.iceConnectionState === "connected") {
      setConnection("connected", "通话正常");
    } else if (peerConnection.iceConnectionState === "disconnected") {
      setConnection("failed", "网络短暂中断");
    }
  };
}

async function makeOffer() {
  if (!peerConnection) createPeerConnection();
  try {
    const offer = await peerConnection.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
      iceRestart: false
    });
    await peerConnection.setLocalDescription(offer);
    socket.send(JSON.stringify({ type: "signal", data: { description: peerConnection.localDescription } }));
  } catch (error) {
    setConnection("failed", "无法创建通话");
  }
}

async function handleSignal(data) {
  if (!peerConnection) createPeerConnection();

  if (data.description) {
    await peerConnection.setRemoteDescription(new RTCSessionDescription(data.description));
    remoteDescriptionSet = true;
    for (const candidate of pendingIceCandidates) {
      await peerConnection.addIceCandidate(candidate);
    }
    pendingIceCandidates = [];
    if (data.description.type === "offer") {
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      socket.send(JSON.stringify({ type: "signal", data: { description: peerConnection.localDescription } }));
    }
  } else if (data.candidate) {
    try {
      const candidate = new RTCIceCandidate(data.candidate);
      if (remoteDescriptionSet) {
        await peerConnection.addIceCandidate(candidate);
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
  if (iceRestartPending || role !== "seat" || !peerConnection) return;
  iceRestartPending = true;
  try {
    const offer = await peerConnection.createOffer({ iceRestart: true });
    await peerConnection.setLocalDescription(offer);
    socket.send(JSON.stringify({ type: "signal", data: { description: peerConnection.localDescription } }));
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

joinForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const code = normalizeCode(codeInput.value);
  if (!code) {
    setLobbyStatus("请输入会议码");
    return;
  }
  hasLeft = false;
  role = "callee";
  pendingJoinCode = code;
  setLobbyStatus("");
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
  if (!localStream) return;
  const audioTrack = localStream.getAudioTracks()[0];
  if (!audioTrack) return;
  audioTrack.enabled = !audioTrack.enabled;
  muteButton.classList.toggle("active", !audioTrack.enabled);
  muteText.textContent = audioTrack.enabled ? "静音" : "已静音";
  muteIcon.textContent = audioTrack.enabled ? "麦" : "静";
});

screenButton.addEventListener("click", async () => {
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
}
