import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

test("meeting code normalization", () => {
  const normalize = (value) =>
    value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();

  assert.equal(normalize(" ab-c12 3 "), "ABC123");
  assert.equal(normalize("123456789"), "12345678");
});

test("rejoining replaces the previous socket for the same guest", async (t) => {
  const portServer = createServer();
  await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve));
  const { port } = portServer.address();
  await new Promise((resolve) => portServer.close(resolve));

  const child = spawn(process.execPath, ["server.js"], {
    env: { ...process.env, NODE_ENV: "test", PORT: String(port) },
    stdio: "ignore"
  });
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Meeting server exited before starting");
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) break;
      await delay(50);
    } catch {
      await delay(50);
    }
  }
  assert.equal((await fetch(`${baseUrl}/health`)).ok, true);

  const loginResponse = await fetch(`${baseUrl}/api/seat/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "seat1", password: "seat1" })
  });
  const seat = await loginResponse.json();
  assert.equal(loginResponse.ok, true);

  const url = `ws://127.0.0.1:${port}/ws`;
  const connect = async () => {
    const socket = new WebSocket(url);
    sockets.push(socket);
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return socket;
  };
  const receive = (socket, expectedType) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${expectedType}`)), 3000);
    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type !== expectedType) return;
      clearTimeout(timeout);
      socket.off("message", onMessage);
      resolve(message);
    };
    socket.on("message", onMessage);
  });

  const seatSocket = await connect();
  const seatJoined = receive(seatSocket, "room-joined");
  seatSocket.send(JSON.stringify({ type: "seat", code: seat.code, token: seat.token }));
  await seatJoined;

  const clientId = "a".repeat(32);
  const previousGuest = await connect();
  const previousJoined = receive(previousGuest, "room-joined");
  previousGuest.send(JSON.stringify({ type: "join", code: seat.code, clientId }));
  await previousJoined;

  const reconnectedGuest = await connect();
  const reconnected = receive(reconnectedGuest, "room-joined");
  reconnectedGuest.send(JSON.stringify({ type: "rejoin", code: seat.code, clientId }));
  await reconnected;

  const otherGuest = await connect();
  const fullRoom = receive(otherGuest, "error");
  otherGuest.send(JSON.stringify({
    type: "join",
    code: seat.code,
    clientId: "b".repeat(32)
  }));
  assert.match((await fullRoom).message, /会议已满/);
});

test("a dropped guest keeps the room for a grace period before the seat is told", async (t) => {
  const portServer = createServer();
  await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve));
  const { port } = portServer.address();
  await new Promise((resolve) => portServer.close(resolve));

  const child = spawn(process.execPath, ["server.js"], {
    env: { ...process.env, NODE_ENV: "test", PORT: String(port), DISCONNECT_GRACE_MS: "800" },
    stdio: "ignore"
  });
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) break;
    } catch {
      // Server not listening yet.
    }
    await delay(50);
  }

  const seat = await (await fetch(`${baseUrl}/api/seat/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "seat1", password: "seat1" })
  })).json();

  const connect = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(socket);
    socket.messages = [];
    socket.on("message", (raw) => socket.messages.push(JSON.parse(raw.toString()).type));
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    return socket;
  };
  const waitFor = async (socket, type, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (socket.messages.includes(type)) return true;
      await delay(25);
    }
    return false;
  };

  const seatSocket = await connect();
  seatSocket.send(JSON.stringify({ type: "seat", code: seat.code, token: seat.token }));
  assert.equal(await waitFor(seatSocket, "room-joined"), true);

  const clientId = "c".repeat(32);
  const guest = await connect();
  guest.send(JSON.stringify({ type: "join", code: seat.code, clientId }));
  assert.equal(await waitFor(guest, "room-joined"), true);
  assert.equal(await waitFor(seatSocket, "peer-joined"), true);

  guest.terminate();
  await delay(300);
  assert.equal(seatSocket.messages.includes("peer-left"), false);

  const returning = await connect();
  returning.send(JSON.stringify({ type: "rejoin", code: seat.code, clientId }));
  assert.equal(await waitFor(returning, "room-joined"), true);
  await delay(1000);
  assert.equal(seatSocket.messages.includes("peer-left"), false);

  returning.terminate();
  assert.equal(await waitFor(seatSocket, "peer-left"), true);
});

test("a guest can join a seat code before the seat arrives, and other codes are rejected", async (t) => {
  const portServer = createServer();
  await new Promise((resolve) => portServer.listen(0, "127.0.0.1", resolve));
  const { port } = portServer.address();
  await new Promise((resolve) => portServer.close(resolve));
  const child = spawn(process.execPath, ["server.js"], {
    env: { ...process.env, NODE_ENV: "test", PORT: String(port) },
    stdio: "ignore"
  });
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.terminate();
    child.kill("SIGTERM");
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch { /* not up yet */ }
    await delay(50);
  }

  const open = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(socket);
    socket.messages = [];
    socket.on("message", (raw) => socket.messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => socket.once("open", resolve));
    return socket;
  };
  const has = (socket, type) => socket.messages.some((m) => m.type === type);

  const bad = await open();
  bad.send(JSON.stringify({ type: "join", code: "999999" }));
  await delay(200);
  assert.equal(has(bad, "error"), true);

  const guest = await open();
  guest.send(JSON.stringify({ type: "join", code: "100001", clientId: "a".repeat(32) }));
  await delay(200);
  assert.equal(has(guest, "room-joined"), true);

  const login = await (await fetch(`http://127.0.0.1:${port}/api/seat/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "seat1", password: "seat1" })
  })).json();
  const seat = await open();
  seat.send(JSON.stringify({ type: "seat", code: login.code, token: login.token }));
  await delay(300);
  assert.equal(has(seat, "peer-joined"), true);
  assert.equal(has(guest, "peer-joined"), true);
});
