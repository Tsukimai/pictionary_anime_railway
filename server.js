const path = require("path");
const fs = require("fs");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

// Railway/代理环境建议
app.set("trust proxy", 1);

// 健康检查：用于 Railway 或你自己验证服务是否存活
app.get("/health", (req, res) => res.status(200).send("ok"));

const io = new Server(server, {
  // 你当前是前后端同域（Express 静态托管），其实不需要 CORS；
  // 先放开方便以后前端拆到 Vercel 等平台。
  cors: { origin: true, credentials: true },

  transports: ["websocket", "polling"],

  // 心跳：对“长时间不操作/网络抖动导致断连”很关键
  pingInterval: 25000,
  pingTimeout: 30000
});

const PORT = process.env.PORT || 3000;

// 读取词库：[{title, tags}, ...]
// 注意：anime_data.json 必须和 server.js 同级（你当前就是这样写的）
const WORDS = JSON.parse(
  fs.readFileSync(path.join(__dirname, "anime_data.json"), "utf-8")
);

// 静态资源目录（确保你的 index.html/client.js/style.css/bg.jpg 在 public/ 下）
// 你当前 server.js 就是这么写的：app.use(express.static(path.join(__dirname, "public")));
app.use(express.static(path.join(__dirname, "public")));

// ==========================
// 工具函数：洗牌 / 抽题（不重复）
// ==========================
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function pickWordForRoom(room) {
  if (!room.wordBag || room.wordBag.length !== WORDS.length) {
    room.wordBag = shuffle([...WORDS]);
    room.wordBagIdx = 0;
  }
  if (room.wordBagIdx >= room.wordBag.length) {
    room.wordBag = shuffle([...WORDS]);
    room.wordBagIdx = 0;
  }
  const item = room.wordBag[room.wordBagIdx++];
  return {
    title: item.title,
    tags: Array.isArray(item.tags) ? item.tags : []
  };
}

// 避免跳过时抽到同一个题（最多尝试 12 次）
function pickDifferentWord(room, currentTitle) {
  let w = null;
  for (let k = 0; k < 12; k++) {
    w = pickWordForRoom(room);
    if (!w || w.title !== currentTitle) return w;
  }
  return w || pickWordForRoom(room);
}

// ==========================
// 相似度：Levenshtein 相似度（0~1）
// ==========================
function normalizeText(s) {
  return (s || "")
    .toString()
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[.,/#!$%^&*;:{}=\-_`~()，。！？、：；“”‘’（）【】《》\[\]]/g, "");
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    const ca = a.charAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cb = b.charAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[m][n];
}

function similarity(a, b) {
  const A = normalizeText(a);
  const B = normalizeText(b);
  if (!A && !B) return 1;
  if (!A || !B) return 0;
  if (A === B) return 1;
  const dist = levenshtein(A, B);
  const maxLen = Math.max(A.length, B.length);
  return Math.max(0, 1 - dist / maxLen);
}

// ==========================
// 房间结构
// ==========================
const rooms = new Map();

function getPlayerName(room, socketId) {
  return room?.players?.get(socketId)?.name || "-";
}

function getRoomPlayers(roomId) {
  const room = rooms.get(roomId);
  if (!room) return [];
  const arr = [];
  for (const [sid, p] of room.players.entries()) {
    arr.push({ socketId: sid, name: p.name, score: p.score });
  }
  return arr;
}

function broadcastRoomState(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;

  io.to(roomId).emit("room_state", {
    roomId,
    hostId: room.hostId,
    hostName: getPlayerName(room, room.hostId),
    drawerId: room.drawerId,
    drawerName: room.drawerId ? getPlayerName(room, room.drawerId) : "-",
    players: getRoomPlayers(roomId)
  });
}

function sendWordToPlayers(roomId) {
  const room = rooms.get(roomId);
  if (!room || !room.word || !room.drawerId) return;

  io.to(room.drawerId).emit("your_word", {
    title: room.word.title,
    tags: room.word.tags
  });

  io.to(roomId).except(room.drawerId).emit("word_hint", {
    tags: room.word.tags,
    titleLength: room.word.title.length
  });
}

function startRound(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;

  const ids = Array.from(room.players.keys());
  if (ids.length < 2) {
    io.to(roomId).emit("system_msg", "至少需要 2 人才能开始游戏。");
    return;
  }

  let nextDrawer = ids[0];
  if (room.drawerId && ids.includes(room.drawerId)) {
    const idx = ids.indexOf(room.drawerId);
    nextDrawer = ids[(idx + 1) % ids.length];
  }

  room.drawerId = nextDrawer;
  room.word = pickWordForRoom(room);
  room.nearHintCooldown = new Map();

  io.to(roomId).emit("round_started", {
    drawerId: room.drawerId,
    drawerName: getPlayerName(room, room.drawerId)
  });

  io.to(roomId).emit("clear_canvas");
  sendWordToPlayers(roomId);
  broadcastRoomState(roomId);
}

function endRound(roomId, reason) {
  const room = rooms.get(roomId);
  if (!room) return;

  io.to(roomId).emit("round_ended", {
    reason,
    answer: room.word ? room.word.title : ""
  });

  room.word = null;
  room.nearHintCooldown = new Map();
  broadcastRoomState(roomId);

  // 自动进入下一位画手
  setTimeout(() => {
    const r = rooms.get(roomId);
    if (!r) return;
    if (r.word) return;
    if (r.players.size < 2) return;
    startRound(roomId);
  }, 900);
}

io.on("connection", (socket) => {
  socket.on("create_room", ({ roomId, name }, cb) => {
    roomId = (roomId || "").trim();
    name = (name || "玩家").trim().slice(0, 12);

    if (!roomId) return cb?.({ ok: false, msg: "房间号不能为空。" });
    if (rooms.has(roomId)) return cb?.({ ok: false, msg: "房间已存在，请换一个房间号。" });

    const room = {
      hostId: socket.id,
      drawerId: null,
      word: null,
      wordBag: shuffle([...WORDS]),
      wordBagIdx: 0,
      players: new Map(),
      nearHintCooldown: new Map()
    };

    room.players.set(socket.id, { name, score: 0 });
    rooms.set(roomId, room);

    socket.join(roomId);
    socket.emit("joined", { roomId });
    io.to(roomId).emit("system_msg", `${name} 创建了房间 ${roomId}`);
    broadcastRoomState(roomId);

    cb?.({ ok: true });
  });

  socket.on("join_room", ({ roomId, name }, cb) => {
    roomId = (roomId || "").trim();
    name = (name || "玩家").trim().slice(0, 12);

    const room = rooms.get(roomId);
    if (!room) return cb?.({ ok: false, msg: "房间不存在。" });

    room.players.set(socket.id, { name, score: 0 });
    socket.join(roomId);

    socket.emit("joined", { roomId });
    io.to(roomId).emit("system_msg", `${name} 加入了房间`);
    broadcastRoomState(roomId);

    cb?.({ ok: true });
  });

  socket.on("start_game", ({ roomId }, cb) => {
    const room = rooms.get(roomId);
    if (!room) return cb?.({ ok: false, msg: "房间不存在。" });
    if (socket.id !== room.hostId) return cb?.({ ok: false, msg: "只有房主可以开始。" });

    startRound(roomId);
    cb?.({ ok: true });
  });

  socket.on("skip_word", ({ roomId }, cb) => {
    const room = rooms.get(roomId);
    if (!room) return cb?.({ ok: false, msg: "房间不存在。" });
    if (socket.id !== room.drawerId) return cb?.({ ok: false, msg: "你不是画手，不能跳过。" });
    if (!room.word) return cb?.({ ok: false, msg: "当前没有进行中的回合。" });

    const old = room.word.title;
    room.word = pickDifferentWord(room, old);
    room.nearHintCooldown = new Map();

    io.to(roomId).emit("system_msg", `🎲 画手跳过了题目，已更换新题`);
    io.to(roomId).emit("clear_canvas");
    sendWordToPlayers(roomId);
    broadcastRoomState(roomId);

    cb?.({ ok: true });
  });

  socket.on("end_round", ({ roomId }, cb) => {
    const room = rooms.get(roomId);
    if (!room) return cb?.({ ok: false, msg: "房间不存在。" });
    if (socket.id !== room.drawerId) return cb?.({ ok: false, msg: "你不是画手，不能结束回合。" });
    if (!room.word) return cb?.({ ok: false, msg: "当前没有进行中的回合。" });

    endRound(roomId, "ended_by_drawer");
    cb?.({ ok: true });
  });

  socket.on("draw", ({ roomId, stroke }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    if (socket.id !== room.drawerId) return;
    socket.to(roomId).emit("draw", { stroke });
  });

  socket.on("clear_canvas", ({ roomId }, cb) => {
    const room = rooms.get(roomId);
    if (!room) return cb?.({ ok: false, msg: "房间不存在。" });
    if (socket.id !== room.drawerId) return cb?.({ ok: false, msg: "你不是画手，不能清空。" });
    io.to(roomId).emit("clear_canvas");
    cb?.({ ok: true });
  });

  socket.on("chat", ({ roomId, text }) => {
    const room = rooms.get(roomId);
    if (!room) return;

    const player = room.players.get(socket.id);
    if (!player) return;

    text = (text || "").trim();
    if (!text) return;
    if (text.length > 60) text = text.slice(0, 60);

    const name = player.name;

    if (room.word && socket.id !== room.drawerId) {
      const ans = room.word.title;

      if (normalizeText(text) === normalizeText(ans)) {
        io.to(roomId).emit("chat", { name, text });
        player.score += 10;
        io.to(roomId).emit("system_msg", `🎉 ${name} 猜中了！+10 分`);
        endRound(roomId, "guessed");
        return;
      }

      const sim = similarity(text, ans);
      if (sim >= 0.6) {
        const now = Date.now();
        const last = room.nearHintCooldown.get(socket.id) || 0;

        if (now - last >= 1500) {
          room.nearHintCooldown.set(socket.id, now);
          socket.emit("private_chat", { name, text });
          socket.emit("near_hint", { similarity: Math.round(sim * 100) });
        }
        return;
      }

      io.to(roomId).emit("chat", { name, text });
      return;
    }

    io.to(roomId).emit("chat", { name, text });
  });

  socket.on("disconnect", () => {
    for (const [roomId, room] of rooms.entries()) {
      if (!room.players.has(socket.id)) continue;

      const leftName = room.players.get(socket.id)?.name || "玩家";
      room.players.delete(socket.id);

      io.to(roomId).emit("system_msg", `${leftName} 离开了房间`);

      if (room.hostId === socket.id) {
        const ids = Array.from(room.players.keys());
        room.hostId = ids[0] || null;
        if (room.hostId) io.to(roomId).emit("system_msg", "房主已自动转移。");
      }

      if (room.drawerId === socket.id && room.word) {
        endRound(roomId, "drawer_left");
      }

      if (room.players.size === 0) {
        rooms.delete(roomId);
      } else {
        broadcastRoomState(roomId);
      }
    }
  });
});

// Railway 必须监听 0.0.0.0
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});

