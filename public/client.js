const socket = io({
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 500,
  reconnectionDelayMax: 3000,
  timeout: 20000
});

let currentRoom = null;
let drawerId = null;
let isDrawer = false;

const $ = (id) => document.getElementById(id);

const nameEl = $("name");
const roomEl = $("room");
const meEl = $("me");
const roomIdEl = $("roomId");
const hostNameEl = $("hostName");
const drawerNameEl = $("drawerName");
const hintEl = $("hint");
const wordEl = $("word");
const playersEl = $("players");
const logEl = $("log");
const chatEl = $("chat");

const createBtn = $("create");
const joinBtn = $("join");
const startBtn = $("start");

const skipBtn = $("skip");
const endBtn = $("end");
const clearBtn = $("clear");

const canvas = $("canvas");
const ctx = canvas.getContext("2d");
ctx.lineCap = "round";
ctx.lineJoin = "round";

const preview = $("preview");
const pctx = preview.getContext("2d");
pctx.lineCap = "round";
pctx.lineJoin = "round";

const sizeEl = $("size");
const colorEl = $("color");
const toolEl = $("tool");
const paletteEl = $("palette");

function logLine(text) {
  const div = document.createElement("div");
  div.textContent = text;
  logEl.appendChild(div);
  logEl.scrollTop = logEl.scrollHeight;
}

function updateIdentityUI() {
  meEl.textContent = socket.id || "-";
}

function recomputeIsDrawer() {
  isDrawer = !!(drawerId && socket.id && drawerId === socket.id);
}

function setButtons() {
  startBtn.disabled = !currentRoom;
  skipBtn.disabled = !isDrawer;
  endBtn.disabled = !isDrawer;
  clearBtn.disabled = !isDrawer;
}

function renderPlayers(players) {
  playersEl.innerHTML = "";
  players
    .sort((a, b) => b.score - a.score)
    .forEach((p) => {
      const li = document.createElement("li");
      const you = (socket.id && p.socketId === socket.id) ? " ←你" : "";
      const draw = (drawerId && p.socketId === drawerId) ? " 🎨" : "";
      li.textContent = `${p.name} (${p.score})${draw}${you}`;
      playersEl.appendChild(li);
    });
}

function clearCanvas() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}
function clearPreview() {
  pctx.clearRect(0, 0, preview.width, preview.height);
}

function getPos(e) {
  const rect = canvas.getBoundingClientRect();
  const x = (e.clientX - rect.left) * (canvas.width / rect.width);
  const y = (e.clientY - rect.top) * (canvas.height / rect.height);
  return { x, y };
}

// ===== 调色盘 =====
const PALETTE = [
  "#111111", "#ffffff", "#ff4757", "#ffa502", "#fffa65",
  "#2ed573", "#1e90ff", "#3742fa", "#a55eea", "#ff6b81",
  "#7bed9f", "#70a1ff"
];
PALETTE.forEach((c) => {
  const d = document.createElement("div");
  d.className = "sw";
  d.style.background = c;
  d.onclick = () => { colorEl.value = c; };
  paletteEl.appendChild(d);
});

// ===== 绘制 =====
function drawStrokeOn(context, s) {
  context.strokeStyle = s.color;
  context.lineWidth = s.size || 5;

  if (s.type === "pen") {
    context.beginPath();
    context.moveTo(s.from.x, s.from.y);
    context.lineTo(s.to.x, s.to.y);
    context.stroke();
    return;
  }
  if (s.type === "line") {
    context.beginPath();
    context.moveTo(s.from.x, s.from.y);
    context.lineTo(s.to.x, s.to.y);
    context.stroke();
    return;
  }
  if (s.type === "rect") {
    const x = Math.min(s.from.x, s.to.x);
    const y = Math.min(s.from.y, s.to.y);
    const w = Math.abs(s.to.x - s.from.x);
    const h = Math.abs(s.to.y - s.from.y);
    context.strokeRect(x, y, w, h);
    return;
  }
  if (s.type === "circle") {
    const cx = (s.from.x + s.to.x) / 2;
    const cy = (s.from.y + s.to.y) / 2;
    const rx = Math.abs(s.to.x - s.from.x) / 2;
    const ry = Math.abs(s.to.y - s.from.y) / 2;

    context.save();
    context.translate(cx, cy);
    context.scale(rx || 1, ry || 1);
    context.beginPath();
    context.arc(0, 0, 1, 0, Math.PI * 2);
    context.restore();
    context.stroke();
    return;
  }
}

// ===== 按钮（带 ack） =====
createBtn.onclick = () => {
  socket.emit("create_room", { roomId: roomEl.value, name: nameEl.value }, (res) => {
    if (!res?.ok) alert(res?.msg || "创建失败");
  });
};
joinBtn.onclick = () => {
  socket.emit("join_room", { roomId: roomEl.value, name: nameEl.value }, (res) => {
    if (!res?.ok) alert(res?.msg || "加入失败");
  });
};
startBtn.onclick = () => {
  socket.emit("start_game", { roomId: currentRoom }, (res) => {
    if (!res?.ok) alert(res?.msg || "开始失败");
  });
};
skipBtn.onclick = () => {
  socket.emit("skip_word", { roomId: currentRoom }, (res) => {
    if (!res?.ok) logLine(`[按钮反馈] 跳过失败：${res?.msg || "unknown"}`);
    else logLine("[按钮反馈] 已请求跳过题目");
  });
};
endBtn.onclick = () => {
  socket.emit("end_round", { roomId: currentRoom }, (res) => {
    if (!res?.ok) logLine(`[按钮反馈] 结束失败：${res?.msg || "unknown"}`);
    else logLine("[按钮反馈] 已请求结束回合");
  });
};
clearBtn.onclick = () => {
  socket.emit("clear_canvas", { roomId: currentRoom }, (res) => {
    if (!res?.ok) logLine(`[按钮反馈] 清空失败：${res?.msg || "unknown"}`);
    else logLine("[按钮反馈] 已清空画布");
  });
};

chatEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    socket.emit("chat", { roomId: currentRoom, text: chatEl.value });
    chatEl.value = "";
  }
});

// ===== Socket 事件 =====
socket.on("connect", () => {
  updateIdentityUI();
  logLine(`[连接恢复] ${socket.id}`);
});
socket.on("disconnect", (reason) => logLine(`[连接断开] ${reason}`));

socket.on("joined", ({ roomId }) => {
  currentRoom = roomId;
  roomIdEl.textContent = currentRoom;
  updateIdentityUI();
  logLine(`已进入房间：${roomId}`);
  setButtons();
});

socket.on("system_msg", (msg) => logLine(`[系统] ${msg}`));
socket.on("chat", ({ name, text }) => logLine(`${name}: ${text}`));

// ✅ 私密回显：只自己能看到（用于“接近答案”的那次猜测）
socket.on("private_chat", ({ name, text }) => {
  logLine(`${name}: ${text}（仅你可见）`);
});

socket.on("near_hint", ({ similarity }) => {
  logLine(`⚠️ 你很接近了！（相似度约 ${similarity}%）`);
});

socket.on("room_state", (state) => {
  drawerId = state.drawerId;
  recomputeIsDrawer();

  hostNameEl.textContent = state.hostName || "-";
  drawerNameEl.textContent = state.drawerName || "-";

  renderPlayers(state.players || []);
  setButtons();
});

socket.on("round_started", ({ drawerId: dId, drawerName }) => {
  drawerId = dId;
  recomputeIsDrawer();

  drawerNameEl.textContent = drawerName || "-";
  wordEl.textContent = isDrawer ? "(等待题目下发...)" : "-";
  hintEl.textContent = "-";
  clearPreview();

  setButtons();
});

socket.on("your_word", ({ title, tags }) => {
  wordEl.textContent = title;
  hintEl.textContent = `标签：${tags.join(" / ") || "无"}`;
});
socket.on("word_hint", ({ tags, titleLength }) => {
  hintEl.textContent = `标签：${tags.join(" / ") || "无"} ｜ 字数：${titleLength}`;
  wordEl.textContent = "-";
});

socket.on("round_ended", ({ reason, answer }) => {
  logLine(`[回合结束] 原因：${reason}｜答案：${answer}`);
  hintEl.textContent = "-";
  wordEl.textContent = "-";
  clearPreview();
});

socket.on("draw", ({ stroke }) => drawStrokeOn(ctx, stroke));
socket.on("clear_canvas", () => { clearCanvas(); clearPreview(); });

// ===== 画画交互 =====
let drawing = false;
let startPos = null;
let lastPos = null;

canvas.addEventListener("mousedown", (e) => {
  recomputeIsDrawer();
  if (!isDrawer) return;

  drawing = true;
  startPos = getPos(e);
  lastPos = startPos;

  if (toolEl.value !== "pen") clearPreview();
});

window.addEventListener("mouseup", () => {
  recomputeIsDrawer();
  if (!isDrawer || !drawing) return;

  drawing = false;
  const tool = toolEl.value;
  const endPos = lastPos;

  if (tool !== "pen" && startPos && endPos) {
    const stroke = {
      type: tool,
      from: startPos,
      to: endPos,
      color: colorEl.value,
      size: Number(sizeEl.value)
    };
    clearPreview();
    drawStrokeOn(ctx, stroke);
    socket.emit("draw", { roomId: currentRoom, stroke });
  }

  startPos = null;
  lastPos = null;
});

canvas.addEventListener("mousemove", (e) => {
  recomputeIsDrawer();
  if (!isDrawer || !drawing) return;

  const now = getPos(e);
  const tool = toolEl.value;

  if (tool === "pen") {
    const stroke = {
      type: "pen",
      from: lastPos,
      to: now,
      color: colorEl.value,
      size: Number(sizeEl.value)
    };
    drawStrokeOn(ctx, stroke);
    socket.emit("draw", { roomId: currentRoom, stroke });
  } else {
    clearPreview();
    drawStrokeOn(pctx, {
      type: tool,
      from: startPos,
      to: now,
      color: colorEl.value,
      size: Number(sizeEl.value)
    });
  }

  lastPos = now;
});

