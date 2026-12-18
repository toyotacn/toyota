import express from "express";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { randomInt, randomBytes } from "node:crypto";

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
// A dropped socket (backgrounded phone, brief network loss) keeps its seat in the room for
// this long, so the other side is not told the peer left and the call is not torn down.
const DISCONNECT_GRACE_MS = Number(process.env.DISCONNECT_GRACE_MS) || 30_000;
const rooms = new Map();
const seatSessions = new Map();

if (process.env.NODE_ENV === "production") {
  if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 12) {
    throw new Error("Production requires ADMIN_USERNAME and an ADMIN_PASSWORD of at least 12 characters");
  }
  if (!process.env.SEAT_INITIAL_PASSWORD || process.env.SEAT_INITIAL_PASSWORD.length < 8) {
    throw new Error("Production requires SEAT_INITIAL_PASSWORD of at least 8 characters");
  }
}

app.use(express.json());
app.use(express.static("public"));

const turnUrls = (process.env.TURN_URLS || "")
  .split(",")
  .map((url) => url.trim())
  .filter(Boolean);
if (turnUrls.length && (!process.env.TURN_USERNAME || !process.env.TURN_CREDENTIAL)) {
  throw new Error("TURN_URLS requires TURN_USERNAME and TURN_CREDENTIAL");
}

app.get("/api/rtc-config", (_req, res) => {
  const iceServers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" }
  ];
  if (turnUrls.length) {
    iceServers.push({
      urls: turnUrls,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }
  res.set("Cache-Control", "no-store").json({ iceServers, iceCandidatePoolSize: 10 });
});

const seats = Array.from({ length: 10 }, (_, index) => {
  const number = index + 1;
  return {
    id: number,
    name: `坐席 ${number}`,
    username: `seat${number}`,
    password: process.env.SEAT_INITIAL_PASSWORD || `seat${number}`,
    code: String(100001 + index),
    enabled: true
  };
});

// Short invite link: /j/100001 -> /?code=100001
app.get("/j/:code", (req, res) => {
  const code = String(req.params.code).replace(/\D/g, "").slice(0, 12);
  res.redirect(302, code ? `/?code=${code}` : "/");
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

function unauthorized(res) {
  res.set("WWW-Authenticate", 'Basic realm="Meeting Admin"');
  res.status(401).json({ error: "Unauthorized" });
}

function requireAdmin(req, res, next) {
  const header = req.headers.authorization || "";
  const [scheme, encoded] = header.split(" ");
  if (scheme !== "Basic" || !encoded) return unauthorized(res);

  let credentials;
  try {
    credentials = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return unauthorized(res);
  }

  const separator = credentials.indexOf(":");
  const username = credentials.slice(0, separator);
  const password = credentials.slice(separator + 1);
  if (
    username !== (process.env.ADMIN_USERNAME || "admin") ||
    password !== (process.env.ADMIN_PASSWORD || "admin")
  ) return unauthorized(res);

  next();
}

app.post("/api/seat/login", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const seat = seats.find((item) => item.username === username && item.password === password);
  if (!seat) return res.status(401).json({ error: "账号或密码错误" });
  if (!seat.enabled) return res.status(403).json({ error: "坐席已停用" });

  const token = randomBytes(24).toString("hex");
  seatSessions.set(token, { seatId: seat.id, createdAt: Date.now() });
  res.json({ token, seatId: seat.id, name: seat.name, code: seat.code });
});

app.get("/api/admin/seats", requireAdmin, (_req, res) => {
  res.json({
    seats: seats.map((seat) => ({
      ...seat,
      password: undefined,
      online: Array.from(wss.clients).some((socket) => socket.seatId === seat.id),
      busy: getSeatRoom(seat) ? getSeatRoom(seat).clients.length >= 2 : false
    }))
  });
});

app.patch("/api/admin/seats/:id", requireAdmin, (req, res) => {
  const seat = seats.find((item) => item.id === Number(req.params.id));
  if (!seat) return res.status(404).json({ error: "坐席不存在" });

  if (typeof req.body.name === "string") seat.name = req.body.name.trim().slice(0, 30);
  if (typeof req.body.username === "string") {
    const username = req.body.username.trim();
    if (!/^[a-zA-Z0-9_-]{3,30}$/.test(username)) {
      return res.status(400).json({ error: "账号仅支持字母、数字、下划线和短横线" });
    }
    if (seats.some((item) => item.id !== seat.id && item.username === username)) {
      return res.status(409).json({ error: "账号已被占用" });
    }
    seat.username = username;
  }
  if (typeof req.body.password === "string" && req.body.password) {
    if (req.body.password.length < 6) return res.status(400).json({ error: "密码至少 6 位" });
    seat.password = req.body.password;
  }
  if (typeof req.body.enabled === "boolean") seat.enabled = req.body.enabled;
  res.json({ ok: true });
});

app.post("/api/admin/seats/:id/reset-code", requireAdmin, (req, res) => {
  const seat = seats.find((item) => item.id === Number(req.params.id));
  if (!seat) return res.status(404).json({ error: "坐席不存在" });
  for (let attempts = 0; attempts < 20; attempts += 1) {
    const code = String(randomInt(100000, 1000000));
    if (code !== seat.code && !seats.some((item) => item.code === code)) {
      rooms.delete(seat.code);
      seat.code = code;
      return res.json({ code });
    }
  }
  res.status(500).json({ error: "无法生成会议码" });
});

function createCode() {
  for (let attempts = 0; attempts < 20; attempts += 1) {
    const code = String(randomInt(100000, 1000000));
    if (!rooms.has(code)) return code;
  }
  return randomBytes(4).toString("hex").toUpperCase();
}

function getRoom(code) {
  const room = rooms.get(code);
  if (room && Date.now() - room.updatedAt > ROOM_TTL_MS) {
    rooms.delete(code);
    return null;
  }
  if (room && room.clients.length === 0 && room.emptyUntil && Date.now() > room.emptyUntil) {
    rooms.delete(code);
    return null;
  }
  return room;
}

// A seat's room exists as soon as a guest or the seat asks for it, so either side can arrive first.
function getOrCreateSeatRoom(code) {
  const existing = getRoom(code);
  if (existing) return existing;
  if (!seats.some((seat) => seat.code === code && seat.enabled)) return null;
  const room = { code, clients: [], updatedAt: Date.now() };
  rooms.set(code, room);
  return room;
}

function getPeer(room, socket) {
  return room.clients.find((client) => client !== socket);
}

function replaceRoomClient(room, currentSocket, isSameClient) {
  const replacedClients = room.clients.filter((client) =>
    client !== currentSocket && isSameClient(client)
  );
  if (!replacedClients.length) return;

  room.clients = room.clients.filter((client) => !replacedClients.includes(client));
  for (const client of replacedClients) {
    client.roomCode = null;
    client.close(4001, "Replaced by reconnect");
  }
}

function getClientId(value) {
  return typeof value === "string" && /^[a-f0-9]{32}$/i.test(value) ? value : null;
}

function touch(room) {
  room.updatedAt = Date.now();
}

function getSeatRoom(seat) {
  return rooms.get(seat.code) || null;
}

function send(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function leave(socket) {
  if (!socket.roomCode) return;
  const room = getRoom(socket.roomCode);
  if (!room) return;

  room.clients = room.clients.filter((client) => client !== socket);
  room.updatedAt = Date.now();

  const peer = getPeer(room, socket);
  if (peer) send(peer, { type: "peer-left" });

  if (room.clients.length === 0) room.emptyUntil = Date.now() + 5 * 60 * 1000;
  socket.roomCode = null;
}

function leaveAfterGrace(socket) {
  if (!socket.roomCode) return;
  clearTimeout(socket.leaveTimer);
  socket.leaveTimer = setTimeout(() => leave(socket), DISCONNECT_GRACE_MS);
  socket.leaveTimer.unref();
}

wss.on("connection", (socket) => {
  socket.isAlive = true;
  socket.roomCode = null;

  socket.on("pong", () => {
    socket.isAlive = true;
  });

  socket.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      send(socket, { type: "error", message: "Invalid message" });
      return;
    }

    if (message.type === "heartbeat") {
      send(socket, { type: "heartbeat", time: Date.now() });
      return;
    }

    if (message.type === "seat") {
      const seatCode = String(message.code || "").trim();
      const session = seatSessions.get(String(message.token || ""));
      if (!session) {
        send(socket, { type: "error", message: "坐席登录已失效，请重新登录" });
        return;
      }
      const seat = seats.find((item) =>
        item.id === session.seatId && item.code === seatCode && item.enabled
      );
      if (!seat) {
        send(socket, { type: "error", message: "坐席不可用或会议码已变更" });
        return;
      }

      let room = getRoom(seatCode);
      if (!room) {
        room = { code: seatCode, clients: [], updatedAt: Date.now() };
        rooms.set(seatCode, room);
      }
      replaceRoomClient(room, socket, (client) => client.seatId === seat.id);
      if (room.clients.length >= 2 && !room.clients.includes(socket)) {
        send(socket, { type: "error", message: "该坐席会议已满" });
        return;
      }
      if (!room.clients.includes(socket)) room.clients.push(socket);
      socket.roomCode = seatCode;
      socket.seatId = seat.id;
      touch(room);
      send(socket, { type: "room-joined", code: seatCode, role: "seat" });
      const peer = getPeer(room, socket);
      if (peer) {
        send(peer, { type: "peer-joined" });
        send(socket, { type: "peer-joined" });
      }
      return;
    }

    if (message.type === "rejoin") {
      const code = String(message.code || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
      const clientId = getClientId(message.clientId);
      const room = getOrCreateSeatRoom(code);
      if (!room) {
        send(socket, { type: "error", message: "会议已过期，请重新获取会议码" });
        return;
      }
      if (clientId) {
        replaceRoomClient(room, socket, (client) =>
          !client.seatId && client.clientId === clientId
        );
      }
      if (room.clients.includes(socket)) {
        send(socket, { type: "room-joined", code, role: "callee" });
        return;
      }
      if (room.clients.length >= 2) {
        send(socket, { type: "error", message: "会议已满（仅支持 1 对 1）" });
        return;
      }

      room.clients.push(socket);
      socket.roomCode = code;
      socket.clientId = clientId;
      touch(room);
      room.emptyUntil = null;
      send(socket, { type: "room-joined", code, role: "callee" });
      const peer = getPeer(room, socket);
      if (peer) send(peer, { type: "peer-joined" });
      return;
    }

    if (message.type === "join") {
      const code = String(message.code || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
      const clientId = getClientId(message.clientId);
      if (!code) {
        send(socket, { type: "error", message: "请输入会议码" });
        return;
      }

      const room = getOrCreateSeatRoom(code);
      if (!room) {
        send(socket, { type: "error", message: "会议码无效" });
        return;
      }
      if (clientId) {
        replaceRoomClient(room, socket, (client) =>
          !client.seatId && client.clientId === clientId
        );
      }
      if (room.clients.includes(socket)) return;
      if (room.clients.length >= 2) {
        send(socket, { type: "error", message: "会议已满（仅支持 1 对 1）" });
        return;
      }

      room.clients.push(socket);
      socket.roomCode = code;
      socket.clientId = clientId;
      touch(room);

      send(socket, { type: "room-joined", code, role: "callee" });
      for (const client of room.clients) {
        if (client !== socket) send(client, { type: "peer-joined" });
      }
      return;
    }

    if (message.type === "leave") {
      leave(socket);
      send(socket, { type: "left" });
      return;
    }

    if (message.type === "signal") {
      if (!socket.roomCode) return;
      const room = getRoom(socket.roomCode);
      if (!room) return;
      touch(room);
      const peer = getPeer(room, socket);
      if (peer) send(peer, { type: "signal", data: message.data });
    }
  });

  socket.on("close", () => leaveAfterGrace(socket));
  socket.on("error", () => leaveAfterGrace(socket));
});

const heartbeatTimer = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 20_000);
heartbeatTimer.unref();

const roomCleanupTimer = setInterval(() => {
  const cutoff = Date.now() - ROOM_TTL_MS;
  for (const [code, room] of rooms) {
    if (room.updatedAt < cutoff) rooms.delete(code);
    else if (room.clients.length === 0 && room.emptyUntil && Date.now() > room.emptyUntil) rooms.delete(code);
  }
}, 5 * 60 * 1000);
roomCleanupTimer.unref();

const port = Number(process.env.PORT) || 3000;
server.listen(port, "0.0.0.0", () => {
  console.log(`Meeting server listening on http://0.0.0.0:${port}`);
});
