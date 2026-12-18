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
