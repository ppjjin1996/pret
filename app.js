// 발표 화면 공유 - 클라이언트 (정적 호스팅 + GAS 시그널링)
// 발표자 1명 → 시청자 N명, 시청자마다 RTCPeerConnection 하나 (P2P 메시)
//
// GAS는 실시간 연결(WebSocket)이 없어서 폴링으로 연결 정보를 주고받는다.
// 요청 수를 줄이려고 ICE 후보를 모두 모은 뒤 SDP 한 번에 보내고(non-trickle),
// 연결된 뒤에는 WebRTC 데이터 채널로 직접 통신하며 시청자는 폴링을 멈춘다.

const CFG = Object.assign(
  { SIGNAL_URL: "", iceServers: [{ urls: "stun:stun.l.google.com:19302" }], presenterPollMs: 2000, viewerPollMs: 1500 },
  window.APP_CONFIG || {}
);
const SIGNAL_URL = CFG.SIGNAL_URL || "api";
const RTC_CONFIG = { iceServers: CFG.iceServers };
const HOME_URL = location.origin + location.pathname;

const $ = (id) => document.getElementById(id);
const show = (id) => document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== id));
let toastTimer;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2500);
}

/* ───────────────────────── 시그널링 (GAS) ───────────────────────── */

// text/plain 으로 보내야 CORS 사전 요청(preflight) 없이 GAS에 전달된다.
async function api(action, body = {}) {
  let res;
  try {
    res = await fetch(SIGNAL_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action, ...body }),
    });
  } catch {
    throw new Error("중계 서버에 연결할 수 없습니다.");
  }
  const json = await res.json().catch(() => null);
  if (!json) throw new Error("중계 서버 응답이 올바르지 않습니다. SIGNAL_URL 설정을 확인하세요.");
  if (!json.ok) throw new Error(json.error || "요청이 실패했습니다.");
  return json;
}

// 페이지를 닫을 때도 전달되도록 sendBeacon 사용
function beacon(action, body) {
  const blob = new Blob([JSON.stringify({ action, ...body })], { type: "text/plain;charset=utf-8" });
  navigator.sendBeacon?.(SIGNAL_URL, blob);
}

function createPoller(params, intervalMs, onMessages, onEnded) {
  let stopped = false;
  let failures = 0;
  (async function loop() {
    while (!stopped) {
      try {
        const r = await api("poll", params);
        failures = 0;
        if (stopped) break;
        if (r.ended) {
          onEnded?.();
          break;
        }
        if (r.messages.length) await onMessages(r.messages);
      } catch {
        failures++; // 일시적 오류는 간격을 늘려 재시도
      }
      await new Promise((ok) => setTimeout(ok, intervalMs * Math.min(1 + failures, 5)));
    }
  })();
  return { stop: () => (stopped = true) };
}

// ICE 후보 수집이 끝날 때까지(최대 ms) 기다린다
function waitIceGathering(pc, ms = 4000) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(t);
      pc.removeEventListener("icegatheringstatechange", done);
      resolve();
    };
    const t = setTimeout(resolve, ms);
    pc.addEventListener("icegatheringstatechange", done);
  });
}

/* ───────────────────────── 발표자 ───────────────────────── */

const P = {
  room: null,
  token: null,
  stream: null,
  poller: null,
  peers: new Map(), // viewerId -> { pc, dc, name, li }
  paused: false,
};

async function captureScreen() {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 15, max: 30 }, width: { max: 2560 }, height: { max: 1440 } },
    audio: true, // 탭/시스템 소리 (브라우저가 지원하는 경우)
  });
  const vt = stream.getVideoTracks()[0];
  vt.contentHint = "detail"; // 슬라이드 글자가 선명하도록 해상도 우선
  vt.addEventListener("ended", onShareStopped);
  return stream;
}

async function startPresenting() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return homeError("이 브라우저는 화면 공유를 지원하지 않습니다. PC용 Chrome·Edge·Firefox를 사용하세요.");
  }
  let stream;
  try {
    stream = await captureScreen();
  } catch {
    return homeError("화면 선택이 취소되었습니다.");
  }
  $("startBtn").disabled = true;
  const title = $("titleInput").value.trim();
  try {
    const r = await api("create", { title });
    P.room = r.room;
    P.token = r.token;
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    $("startBtn").disabled = false;
    return homeError(e.message);
  }
  P.stream = stream;
  $("localVideo").srcObject = stream;
  $("pTitle").textContent = title;
  $("roomCode").textContent = P.room;
  $("shareUrl").textContent = shareLink();
  show("presenter");

  P.poller = createPoller({ room: P.room, token: P.token }, CFG.presenterPollMs, async (messages) => {
    for (const m of messages) await onPresenterMessage(m);
  }, () => toast("방이 만료되었습니다."));
}

async function onPresenterMessage(msg) {
  if (msg.type === "viewer-joined") await addViewer(msg.id, msg.name);
  else if (msg.type === "viewer-left") removeViewer(msg.id);
  else if (msg.type === "signal") await handlePresenterSignal(msg.sender, msg.data);
}

const shareLink = () => `${HOME_URL}?room=${P.room}`;

async function addViewer(id, name) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const dc = pc.createDataChannel("ctrl");
  const li = document.createElement("li");
  li.innerHTML = `<span></span><span class="st">연결 중</span>`;
  li.firstChild.textContent = name;
  $("viewerList").appendChild(li);
  const peer = { pc, dc, name, li };
  P.peers.set(id, peer);
  updateViewerCount();
  toast(`${name} 님이 입장했습니다`);

  dc.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "reaction") floatReaction(String(m.emoji).slice(0, 4));
  };

  for (const track of P.stream.getTracks()) {
    const sender = pc.addTrack(track, P.stream);
    if (track.kind === "video") tuneSender(sender);
  }
  pc.onconnectionstatechange = () => {
    const st = li.querySelector(".st");
    const map = { connected: ["시청 중", true], failed: ["연결 실패", false], disconnected: ["끊김", false] };
    const [label, ok] = map[pc.connectionState] || ["연결 중", false];
    st.textContent = label;
    st.classList.toggle("ok", ok);
    // 시청자가 탭을 닫은 경우 등: 잠시 뒤 목록에서 제거
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      setTimeout(() => P.peers.get(id)?.pc === pc && removeViewer(id), 5000);
    }
  };

  await pc.setLocalDescription(await pc.createOffer());
  await waitIceGathering(pc);
  try {
    await api("signal", { room: P.room, token: P.token, to: id, data: { sdp: pc.localDescription } });
  } catch {
    removeViewer(id);
  }
}

function tuneSender(sender) {
  // 네트워크가 나빠지면 프레임을 줄이고 해상도는 유지 (슬라이드에 유리)
  const params = sender.getParameters();
  params.degradationPreference = "maintain-resolution";
  if (!params.encodings?.length) params.encodings = [{}];
  params.encodings[0].maxBitrate = 2_500_000;
  sender.setParameters(params).catch(() => {});
}

async function handlePresenterSignal(id, data) {
  const peer = P.peers.get(id);
  if (peer && data?.sdp) await peer.pc.setRemoteDescription(data.sdp).catch(() => {});
}

function removeViewer(id) {
  const peer = P.peers.get(id);
  if (!peer) return;
  peer.pc.close();
  peer.li.remove();
  P.peers.delete(id);
  updateViewerCount();
}

const updateViewerCount = () => ($("viewerCount").textContent = P.peers.size);

function onShareStopped() {
  // 브라우저의 '공유 중지'를 눌렀을 때: 방은 유지하고 다시 고를 수 있게 함
  $("stoppedOverlay").hidden = false;
}

async function switchScreen() {
  let next;
  try {
    next = await captureScreen();
  } catch {
    return; // 취소
  }
  const old = P.stream;
  for (const { pc } of P.peers.values()) {
    for (const tr of pc.getTransceivers()) {
      const kind = tr.receiver.track.kind; // sender.track이 null이어도 종류를 알 수 있음
      const replacement = next.getTracks().find((t) => t.kind === kind) || null;
      await tr.sender.replaceTrack(replacement);
    }
  }
  P.stream = next;
  $("localVideo").srcObject = next;
  old.getTracks().forEach((t) => {
    t.removeEventListener("ended", onShareStopped);
    t.stop();
  });
  setPaused(false);
  $("stoppedOverlay").hidden = true;
}

function setPaused(paused) {
  P.paused = paused;
  P.stream.getVideoTracks().forEach((t) => (t.enabled = !paused));
  $("pauseBtn").textContent = paused ? "다시 시작" : "일시정지";
  $("pausedBadge").hidden = !paused;
}

function closeRoom() {
  if (!P.room) return;
  P.poller?.stop();
  P.peers.forEach(({ dc }) => dc.readyState === "open" && dc.send(JSON.stringify({ type: "ended" })));
  beacon("end", { room: P.room, token: P.token });
  P.room = null;
}

function endPresenting() {
  if (!confirm("발표를 종료할까요? 모든 시청자의 연결이 끊어집니다.")) return;
  closeRoom();
  setTimeout(() => {
    P.peers.forEach(({ pc }) => pc.close());
    P.stream?.getTracks().forEach((t) => t.stop());
    location.href = HOME_URL;
  }, 300); // 종료 알림이 데이터 채널로 전달될 시간
}

function floatReaction(emoji) {
  const s = document.createElement("span");
  s.textContent = emoji;
  s.style.left = `${Math.random() * 30}px`;
  $("reactions").appendChild(s);
  setTimeout(() => s.remove(), 2700);
}

/* ───────────────────────── 시청자 ───────────────────────── */

const V = { room: null, id: null, pc: null, dc: null, poller: null, ended: false };

async function joinRoom(code) {
  code = code.trim().toUpperCase();
  if (code.length !== 6) return homeError("6자리 방 코드를 입력하세요.");
  $("joinBtn").disabled = true;
  let r;
  try {
    r = await api("join", { room: code, name: $("nameInput").value.trim() });
  } catch (e) {
    $("joinBtn").disabled = false;
    return homeError(e.message);
  }
  V.room = code;
  V.id = r.id;
  show("viewer");
  setTitle(r.title);
  startIdleTimer();

  V.poller = createPoller({ room: V.room, id: V.id }, CFG.viewerPollMs, async (messages) => {
    for (const m of messages) if (m.type === "signal" && m.data?.sdp) await handleOffer(m.data.sdp);
  }, endedByPresenter);
}

async function handleOffer(sdp) {
  V.pc?.close();
  const pc = (V.pc = createViewerPeer());
  await pc.setRemoteDescription(sdp);
  await pc.setLocalDescription(await pc.createAnswer());
  await waitIceGathering(pc);
  await api("signal", { room: V.room, id: V.id, data: { sdp: pc.localDescription } }).catch(() =>
    setViewerStatus("발표자에게 연결 정보를 보내지 못했습니다.", true)
  );
}

function createViewerPeer() {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  pc.ontrack = (e) => {
    const video = $("remoteVideo");
    if (video.srcObject !== e.streams[0]) video.srcObject = e.streams[0];
    if (e.track.kind === "audio") $("unmuteBtn").hidden = false;
    video.play().catch(() => {});
  };
  pc.ondatachannel = (e) => {
    V.dc = e.channel;
    V.dc.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === "ended") endedByPresenter();
      else if (m.type === "title") setTitle(m.title);
    };
  };
  pc.onconnectionstatechange = () => {
    if (V.ended) return;
    const s = pc.connectionState;
    if (s === "connected") {
      $("viewerStatus").hidden = true;
      V.poller?.stop(); // 연결 이후엔 데이터 채널로 충분 → GAS 호출 중단
    } else if (s === "disconnected") {
      setViewerStatus("연결이 불안정합니다. 다시 연결하는 중…");
    } else if (s === "failed") {
      setViewerStatus("발표자와 연결이 끊어졌습니다. 발표가 끝났거나 네트워크(방화벽) 문제일 수 있습니다.", true);
    }
  };
  return pc;
}

function endedByPresenter() {
  V.ended = true;
  V.poller?.stop();
  V.pc?.close();
  setViewerStatus("발표가 종료되었습니다.", true);
}

function setTitle(t) {
  $("vTitle").textContent = t || "";
  document.title = t ? `${t} - 발표 화면 공유` : "발표 화면 공유";
}

function setViewerStatus(text, withHome = false) {
  const el = $("viewerStatus");
  el.innerHTML = "";
  const p = document.createElement("p");
  p.textContent = text;
  el.appendChild(p);
  if (withHome) {
    const b = document.createElement("button");
    b.textContent = "처음으로";
    b.onclick = () => (location.href = HOME_URL);
    el.appendChild(b);
  }
  el.hidden = false;
}

function leaveRoom() {
  if (!V.room || V.ended) return;
  V.ended = true;
  V.poller?.stop();
  beacon("leave", { room: V.room, id: V.id });
}

function startIdleTimer() {
  // 마우스를 움직이지 않으면 컨트롤 숨김
  const stage = $("stage");
  let t;
  const wake = () => {
    stage.classList.remove("idle");
    clearTimeout(t);
    t = setTimeout(() => stage.classList.add("idle"), 2500);
  };
  ["mousemove", "touchstart", "keydown"].forEach((ev) => stage.addEventListener(ev, wake));
  wake();
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else $("stage").requestFullscreen?.();
}

/* ───────────────────────── 공통 / 이벤트 ───────────────────────── */

function homeError(text) {
  const e = $("homeError");
  e.textContent = text;
  e.hidden = false;
}

$("startBtn").onclick = startPresenting;
$("joinBtn").onclick = () => joinRoom($("codeInput").value);
$("codeInput").addEventListener("keydown", (e) => e.key === "Enter" && joinRoom(e.target.value));
$("switchBtn").onclick = switchScreen;
$("reshareBtn").onclick = switchScreen;
$("pauseBtn").onclick = () => setPaused(!P.paused);
$("endBtn").onclick = endPresenting;
$("copyLinkBtn").onclick = async () => {
  try {
    await navigator.clipboard.writeText(shareLink());
    toast("시청 링크를 복사했습니다");
  } catch {
    toast(shareLink());
  }
};
$("fsBtn").onclick = toggleFullscreen;
$("remoteVideo").ondblclick = toggleFullscreen;
$("leaveBtn").onclick = () => {
  leaveRoom();
  location.href = HOME_URL;
};
$("unmuteBtn").onclick = () => {
  $("remoteVideo").muted = false;
  $("unmuteBtn").hidden = true;
};
document.querySelectorAll(".react").forEach((b) => {
  b.onclick = () => {
    if (V.dc?.readyState === "open") V.dc.send(JSON.stringify({ type: "reaction", emoji: b.dataset.emoji }));
    b.disabled = true;
    setTimeout(() => (b.disabled = false), 800);
  };
});
window.addEventListener("beforeunload", (e) => {
  if (P.room) e.preventDefault(); // 발표 중 실수로 닫는 것 방지
});
window.addEventListener("pagehide", () => {
  closeRoom();
  leaveRoom();
});

// ?room=CODE 링크로 들어오면 바로 입장
const roomParam = new URLSearchParams(location.search).get("room");
if (roomParam) {
  $("codeInput").value = roomParam.toUpperCase();
  joinRoom(roomParam);
}
