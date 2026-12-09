// 발표 화면 공유 - 클라이언트 (정적 호스팅 + GAS 시그널링)
//
// 발표자 1명 → 시청자 N명, 시청자마다 RTCPeerConnection 하나 (P2P 메시)
// · GAS: 방 코드 발급과 최초 연결 정보(SDP) 전달만 담당 (폴링)
// · 연결 후: 화면 영상은 미디어 트랙, 자료 파일·페이지 동기화·반응은 데이터 채널로 직접 전송
//
// 데이터 채널
//   ctrl (발표자→시청자)  {type:'state', view, allowFree, title} | {type:'force'} | {type:'ended'}
//        (시청자→발표자)  {type:'reaction', emoji}
//   file (발표자→시청자)  '{"type":"file-meta",…}' → ArrayBuffer 조각들 → '{"type":"file-end",id}'
//
// view: {kind:'none'} | {kind:'screen'} | {kind:'doc', id, page}   (시청자 쪽은 {kind:'cap', id, page}도 있음)

const CFG = Object.assign(
  {
    SIGNAL_URL: "",
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    presenterPollMs: 2000,
    viewerPollMs: 1500,
    screenMaxBitrate: 8_000_000, // 같은 네트워크(회의실) 기준. 인터넷 너머라면 2~3Mbps 권장
    preferredCodec: "VP9", // 화면 공유 글자에 유리. 발표 PC가 느려 'CPU 제한'이 뜨면 "H264"로
  },
  window.APP_CONFIG || {}
);
const SIGNAL_URL = CFG.SIGNAL_URL || "api";
const RTC_CONFIG = { iceServers: CFG.iceServers };
const HOME_URL = location.origin + location.pathname;
const CHUNK = 16 * 1024; // 데이터 채널 한 번에 보내는 크기 (모든 브라우저 호환)

const QUALITY = {
  sharp: { fps: 15, hint: "detail", pref: "maintain-resolution" },
  smooth: { fps: 30, hint: "motion", pref: "balanced" },
};

const $ = (id) => document.getElementById(id);
const show = (id) => document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== id));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const uid = () => Math.random().toString(36).slice(2, 10);
let toastTimer;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2800);
}
function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}
const sendJson = (ch, obj) => ch && ch.readyState === "open" && ch.send(JSON.stringify(obj));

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

// GAS에서 TURN(중계) 서버 정보를 받아 STUN 목록에 더한다.
let iceLoaded = null;
function loadIceServers() {
  iceLoaded ??= Promise.race([
    api("ice").then((r) => r.iceServers || []),
    new Promise((ok) => setTimeout(() => ok([]), 5000)),
  ])
    .catch(() => [])
    .then((turn) => {
      RTC_CONFIG.iceServers = [...CFG.iceServers, ...turn];
      return turn.length > 0;
    });
  return iceLoaded;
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

/* ═════════════════════════ 발표자 ═════════════════════════ */

const P = {
  room: null,
  token: null,
  title: "",
  poller: null,
  peers: new Map(), // viewerId -> { pc, ctrl, file, vT, aT, name, li, chain, sent }
  media: new MediaStream(), // 시청자 쪽에서 하나의 스트림으로 묶기 위한 빈 스트림
  stream: null, // 화면 캡처 스트림
  docs: [],
  view: { kind: "none" },
  allowFree: true,
  paused: false,
  quality: "sharp",
};

async function startPresenting() {
  $("startBtn").disabled = true;
  P.title = $("titleInput").value.trim();
  try {
    const [r] = await Promise.all([api("create", { title: P.title }), loadIceServers()]);
    P.room = r.room;
    P.token = r.token;
  } catch (e) {
    $("startBtn").disabled = false;
    return homeError(e.message);
  }
  $("pTitle").textContent = P.title;
  $("roomCode").textContent = P.room;
  $("shareUrl").textContent = shareLink();
  show("presenter");
  renderSources();
  renderPresenterView();
  new ResizeObserver(debounce(renderPresenterView, 150)).observe($("pStage"));
  setInterval(updatePeerStats, 2000);

  P.poller = createPoller({ room: P.room, token: P.token }, CFG.presenterPollMs, async (messages) => {
    for (const m of messages) await onPresenterMessage(m);
  }, () => toast("방이 만료되었습니다."));
}

async function onPresenterMessage(msg) {
  if (msg.type === "viewer-joined") await addViewer(msg.id, msg.name);
  else if (msg.type === "viewer-left") removeViewer(msg.id);
  else if (msg.type === "signal") {
    const peer = P.peers.get(msg.sender);
    if (peer && msg.data?.sdp) await peer.pc.setRemoteDescription(msg.data.sdp).catch(() => {});
  }
}

const shareLink = () => `${HOME_URL}?room=${P.room}`;
const stateMsg = () => ({ type: "state", view: P.view, allowFree: P.allowFree, title: P.title });
const broadcast = (msg) => P.peers.forEach((p) => sendJson(p.ctrl, msg));

async function addViewer(id, name) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const ctrl = pc.createDataChannel("ctrl");
  const file = pc.createDataChannel("file");
  file.binaryType = "arraybuffer";
  // 화면 공유를 나중에 켜도 재협상 없이 트랙만 바꿔 끼울 수 있게 미리 자리를 만든다
  const vT = pc.addTransceiver("video", { direction: "sendonly", streams: [P.media] });
  const aT = pc.addTransceiver("audio", { direction: "sendonly", streams: [P.media] });
  preferCodec(vT);
  if (P.stream) {
    vT.sender.replaceTrack(P.stream.getVideoTracks()[0] || null);
    aT.sender.replaceTrack(P.stream.getAudioTracks()[0] || null);
  }

  const li = document.createElement("li");
  li.innerHTML = `<span></span><span class="st">연결 중</span>`;
  li.firstChild.textContent = name;
  $("viewerList").appendChild(li);
  const peer = { pc, ctrl, file, vT, aT, name, li, chain: Promise.resolve(), sent: new Set(), docsDone: 0 };
  P.peers.set(id, peer);
  updateViewerCount();
  toast(`${name} 님이 입장했습니다`);

  ctrl.onopen = () => sendJson(ctrl, stateMsg());
  ctrl.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "reaction") floatReaction(String(m.emoji).slice(0, 4));
  };
  file.onopen = () => P.docs.forEach((d) => queueFile(peer, d));

  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === "connected") applyQuality(peer);
    if (s === "failed" || s === "disconnected") setPeerStatus(peer, s === "failed" ? "연결 실패" : "끊김", false);
    // 시청자가 탭을 닫은 경우 등: 잠시 뒤 목록에서 제거
    if (s === "failed" || s === "closed") setTimeout(() => P.peers.get(id)?.pc === pc && removeViewer(id), 5000);
  };

  await pc.setLocalDescription(await pc.createOffer());
  await waitIceGathering(pc);
  try {
    await api("signal", { room: P.room, token: P.token, to: id, data: { sdp: pc.localDescription } });
  } catch {
    removeViewer(id);
  }
}

function setPeerStatus(peer, text, ok) {
  const st = peer.li.querySelector(".st");
  st.textContent = text;
  st.classList.toggle("ok", ok);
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

/* ── 화면 공유 화질 ── */

function preferCodec(transceiver) {
  try {
    const want = "video/" + String(CFG.preferredCodec || "").toUpperCase();
    const codecs = RTCRtpReceiver.getCapabilities("video").codecs;
    const sorted = [...codecs].sort((a, b) => (b.mimeType.toUpperCase() === want) - (a.mimeType.toUpperCase() === want));
    transceiver.setCodecPreferences(sorted);
  } catch {}
}

function applyQuality(peer) {
  const q = QUALITY[P.quality];
  const sender = peer.vT.sender;
  const params = sender.getParameters();
  if (!params.encodings?.length) return;
  params.degradationPreference = q.pref;
  params.encodings[0].maxBitrate = CFG.screenMaxBitrate;
  params.encodings[0].maxFramerate = q.fps;
  params.encodings[0].scaleResolutionDownBy = 1; // 해상도 축소 금지
  sender.setParameters(params).catch(() => {});
}

function applyQualityAll() {
  const q = QUALITY[P.quality];
  const vt = P.stream?.getVideoTracks()[0];
  if (vt) {
    vt.contentHint = q.hint;
    vt.applyConstraints({ frameRate: { ideal: q.fps, max: 30 } }).catch(() => {});
  }
  P.peers.forEach(applyQuality);
}

// 시청자별 실제 전송 해상도·프레임 표시 (화질 문제 진단용)
async function updatePeerStats() {
  for (const peer of P.peers.values()) {
    if (peer.pc.connectionState !== "connected") continue;
    let label = "시청 중";
    if (P.view.kind === "screen" && P.stream) {
      try {
        const stats = await peer.vT.sender.getStats();
        stats.forEach((r) => {
          if (r.type === "outbound-rtp" && r.frameWidth) {
            label = `${r.frameWidth}×${r.frameHeight} · ${Math.round(r.framesPerSecond || 0)}fps`;
            const lim = { bandwidth: " (대역폭 제한)", cpu: " (CPU 제한)" }[r.qualityLimitationReason];
            if (lim) label += lim;
          }
        });
      } catch {}
    }
    const total = P.docs.length;
    if (total && peer.docsDone < total) label += ` · 자료 ${peer.docsDone}/${total}`;
    setPeerStatus(peer, label, true);
  }
}

/* ── 화면 공유 ── */

async function captureScreen() {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: QUALITY[P.quality].fps, max: 30 }, width: { max: 3840 }, height: { max: 2160 } },
    audio: true, // 탭/시스템 소리 (브라우저가 지원하는 경우)
  });
  const vt = stream.getVideoTracks()[0];
  vt.contentHint = QUALITY[P.quality].hint;
  vt.addEventListener("ended", () => P.stream === stream && stopScreen());
  return stream;
}

async function shareScreen() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return toast("이 기기는 화면 공유를 지원하지 않습니다. PC용 Chrome·Edge를 사용하거나 자료(PDF)를 올려 주세요.");
  }
  let next;
  try {
    next = await captureScreen();
  } catch {
    return; // 취소
  }
  const old = P.stream;
  P.stream = next;
  await replaceTracksAll();
  old?.getTracks().forEach((t) => t.stop());
  $("localVideo").srcObject = next;
  setPaused(false);
  applyQualityAll();
  setView({ kind: "screen" });
}

function stopScreen() {
  const old = P.stream;
  P.stream = null;
  replaceTracksAll();
  old?.getTracks().forEach((t) => t.stop());
  $("localVideo").srcObject = null;
  if (P.view.kind === "screen") {
    const d = P.docs[0];
    setView(d ? { kind: "doc", id: d.id, page: d.lastPage } : { kind: "none" });
  } else renderSources();
  toast("화면 공유를 중지했습니다");
}

async function replaceTracksAll() {
  const v = P.stream?.getVideoTracks()[0] || null;
  const a = P.stream?.getAudioTracks()[0] || null;
  for (const p of P.peers.values()) {
    await p.vT.sender.replaceTrack(v).catch(() => {});
    await p.aT.sender.replaceTrack(a).catch(() => {});
  }
}

function setPaused(paused) {
  P.paused = paused;
  P.stream?.getVideoTracks().forEach((t) => (t.enabled = !paused));
  $("pauseBtn").textContent = paused ? "다시 시작" : "일시정지";
  $("pausedBadge").hidden = !(paused && P.view.kind === "screen");
}

/* ── 자료 ── */

async function addDocs(files) {
  for (const f of files) {
    if (f.size > 200 * 1048576) {
      toast(`${f.name}: 200MB 이하 파일만 올릴 수 있습니다.`);
      continue;
    }
    try {
      toast(`${f.name} 여는 중…`);
      const doc = await openDoc({ id: uid(), name: f.name, mime: f.type || (isPdf("", f.name) ? "application/pdf" : ""), buf: await f.arrayBuffer() });
      P.docs.push(doc);
      P.peers.forEach((p) => p.file.readyState === "open" && queueFile(p, doc));
      if (P.view.kind === "none") setView({ kind: "doc", id: doc.id, page: 1 });
      else renderSources();
    } catch (e) {
      toast(e.message || `${f.name}을(를) 열 수 없습니다.`);
    }
  }
}

function queueFile(peer, doc) {
  if (peer.sent.has(doc.id)) return;
  peer.sent.add(doc.id);
  peer.chain = peer.chain
    .then(() => sendFile(peer.file, doc))
    .then(() => peer.docsDone++)
    .catch(() => {});
}

async function sendFile(ch, doc) {
  ch.bufferedAmountLowThreshold = 1 << 20;
  const waitDrain = () =>
    new Promise((ok) => {
      ch.onbufferedamountlow = () => {
        ch.onbufferedamountlow = null;
        ok();
      };
    });
  ch.send(JSON.stringify({ type: "file-meta", id: doc.id, name: doc.name, size: doc.size, mime: doc.mime }));
  for (let off = 0; off < doc.size; off += CHUNK) {
    if (ch.readyState !== "open") throw new Error("closed");
    if (ch.bufferedAmount > 4 << 20) await waitDrain();
    ch.send(doc.buf.slice(off, off + CHUNK));
  }
  ch.send(JSON.stringify({ type: "file-end", id: doc.id }));
}

/* ── 발표 화면 선택 / 표시 ── */

function setView(v) {
  if (v.kind === "doc") {
    const d = P.docs.find((x) => x.id === v.id);
    if (!d) return;
    v.page = Math.min(Math.max(1, v.page || 1), d.pages);
    d.lastPage = v.page;
  }
  P.view = v;
  $("pausedBadge").hidden = !(P.paused && v.kind === "screen");
  renderPresenterView();
  renderSources();
  broadcast(stateMsg());
}

function gotoPage(delta) {
  if (P.view.kind !== "doc") return;
  setView({ ...P.view, page: P.view.page + delta });
}

function renderSources() {
  const ul = $("sourceList");
  ul.innerHTML = "";
  const item = (label, sub, active, onClick) => {
    const li = document.createElement("li");
    li.className = "source" + (active ? " active" : "");
    li.innerHTML = `<span class="src-name">${esc(label)}</span><span class="src-sub">${esc(sub)}</span>`;
    li.title = label; // 잘린 파일명은 마우스를 올리면 전체 표시
    li.onclick = onClick;
    ul.appendChild(li);
  };
  if (P.stream) item("🖥 화면 공유", P.view.kind === "screen" ? "발표 중" : "", P.view.kind === "screen", () => setView({ kind: "screen" }));
  for (const d of P.docs) {
    const active = P.view.kind === "doc" && P.view.id === d.id;
    item(`📄 ${d.name}`, active ? `발표 중 · ${P.view.page}/${d.pages}쪽` : `${d.pages}쪽`, active, () =>
      setView({ kind: "doc", id: d.id, page: d.lastPage })
    );
  }
  if (!ul.children.length) ul.innerHTML = `<li class="source-empty">아직 없음</li>`;
  $("shareBtn").textContent = P.stream ? "🖥 공유 화면 바꾸기" : "🖥 화면 공유";
  $("screenOpts").hidden = !P.stream;
}

async function renderPresenterView() {
  const v = P.view;
  const stage = $("pStage");
  $("localVideo").hidden = v.kind !== "screen";
  $("pEmpty").hidden = v.kind !== "none";
  $("pDocWrap").hidden = v.kind !== "doc";
  $("pNav").hidden = v.kind !== "doc";
  if (v.kind !== "doc") return;
  const d = P.docs.find((x) => x.id === v.id);
  $("pPage").textContent = `${v.page} / ${d.pages}`;
  $("pPrev").disabled = v.page <= 1;
  $("pNext").disabled = v.page >= d.pages;
  await renderPage(d, v.page, $("pDocCanvas"), stage.clientWidth - 24, stage.clientHeight - 24);
}

/* ── 종료 ── */

function closeRoom() {
  if (!P.room) return;
  P.poller?.stop();
  broadcast({ type: "ended" });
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

/* ═════════════════════════ 시청자 ═════════════════════════ */

const V = {
  room: null,
  id: null,
  pc: null,
  ctrl: null,
  poller: null,
  ended: false,
  presenterView: { kind: "none" }, // 발표자가 지금 보여 주는 화면
  view: { kind: "none" }, // 내가 보고 있는 화면
  follow: true, // 발표자 화면 따라가기
  allowFree: true,
  docs: new Map(), // id -> doc
  incoming: new Map(), // id -> { meta, parts, got }
  recvId: null,
  caps: [], // 내 캡처 (이미지 문서)
  memo: false,
  full: false, // 꽉 찬 화면
  ink: null, // 발표 화면 쪽 메모
  side: null, // 나란히 보기로 연 자료 {kind:'doc'|'cap', id, page}
  inkSide: null, // 나란히 보기 쪽 메모
  active: "main", // 펜·글 메모·키보드·휠이 적용될 쪽 ('main' | 'side')
};

async function joinRoom(code) {
  code = code.trim().toUpperCase();
  if (code.length !== 6) return homeError("6자리 방 코드를 입력하세요.");
  if (!window.RTCPeerConnection) {
    return homeError("이 브라우저는 실시간 영상을 지원하지 않습니다. Chrome·Safari·삼성 인터넷으로 열어 주세요.");
  }
  $("joinBtn").disabled = true;
  $("joinBtn").textContent = "입장 중…";
  let r;
  try {
    [r] = await Promise.all([api("join", { room: code, name: $("nameInput").value.trim() }), loadIceServers()]);
  } catch (e) {
    $("joinBtn").disabled = false;
    $("joinBtn").textContent = "입장";
    return homeError(e.message);
  }
  V.room = code;
  V.id = r.id;
  show("viewer");
  setTitle(r.title);
  setViewerStatus("입장했습니다. 발표자 화면을 불러오는 중…");
  startIdleTimer();
  loadCaptures();
  new ResizeObserver(debounce(renderViewer, 150)).observe($("viewArea"));

  V.offerTimer = setTimeout(() => {
    if (!V.pc && !V.ended) setViewerStatus("발표자 응답을 기다리는 중입니다. 발표자 화면이 켜져 있는지 확인해 주세요.");
  }, 15000);

  V.poller = createPoller({ room: V.room, id: V.id }, CFG.viewerPollMs, async (messages) => {
    for (const m of messages) if (m.type === "signal" && m.data?.sdp) await handleOffer(m.data.sdp);
  }, endedByPresenter);
}

async function handleOffer(sdp) {
  clearTimeout(V.offerTimer);
  setViewerStatus("영상 연결 중…");
  V.pc?.close();
  const pc = (V.pc = createViewerPeer());
  try {
    await pc.setRemoteDescription(sdp);
    await pc.setLocalDescription(await pc.createAnswer());
    await waitIceGathering(pc);
    await api("signal", { room: V.room, id: V.id, data: { sdp: pc.localDescription } });
  } catch (e) {
    return setViewerStatus(`연결 준비 중 오류가 발생했습니다. (${e.message})`, true);
  }
  clearTimeout(V.connectTimer);
  V.connectTimer = setTimeout(() => {
    if (V.pc === pc && pc.connectionState !== "connected" && !V.ended) setViewerStatus(NETWORK_HINT, true);
  }, 20000);
}

const NETWORK_HINT =
  "발표자와 직접 연결하지 못했습니다.\n모바일 데이터(LTE/5G)나 회사 방화벽 환경에서는 중계(TURN) 서버가 필요합니다.\n같은 Wi-Fi에 연결해 다시 시도하거나 관리자에게 문의하세요.";

function createViewerPeer() {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  pc.ontrack = (e) => {
    const video = $("remoteVideo");
    const stream = e.streams[0] || (video.srcObject instanceof MediaStream ? video.srcObject : new MediaStream());
    if (!e.streams[0]) stream.addTrack(e.track);
    if (video.srcObject !== stream) video.srcObject = stream;
    // 소리 자리는 늘 만들어 두므로, 실제 소리가 들어올 때만 '소리 켜기' 표시
    if (e.track.kind === "audio") {
      const showUnmute = () => $("remoteVideo").muted && (($("unmuteBtn").hidden = false), $("menuBtn").classList.add("dot"));
      e.track.addEventListener("unmute", showUnmute);
      if (!e.track.muted) showUnmute();
    }
    video.play().catch(() => {});
  };
  pc.ondatachannel = (e) => {
    const ch = e.channel;
    if (ch.label === "ctrl") {
      V.ctrl = ch;
      ch.onmessage = (ev) => onCtrl(JSON.parse(ev.data));
    } else if (ch.label === "file") {
      ch.binaryType = "arraybuffer";
      ch.onmessage = (ev) => onFileData(ev.data);
    }
  };
  pc.onconnectionstatechange = () => {
    if (V.ended) return;
    const s = pc.connectionState;
    if (s === "connected") {
      clearTimeout(V.connectTimer);
      $("viewerStatus").hidden = true;
      V.poller?.stop(); // 연결 이후엔 데이터 채널로 충분 → GAS 호출 중단
    } else if (s === "disconnected") {
      setViewerStatus("연결이 불안정합니다. 다시 연결하는 중…");
    } else if (s === "failed") {
      setViewerStatus(NETWORK_HINT, true);
    }
  };
  return pc;
}

function onCtrl(m) {
  if (m.type === "state") {
    V.presenterView = m.view;
    V.allowFree = m.allowFree;
    setTitle(m.title);
    if (!V.allowFree) {
      V.follow = true;
      if (V.side) {
        V.side = null;
        setActive("main");
        toast("발표자가 화면을 고정해 나란히 보기를 닫았습니다");
      }
    }
    if (V.follow) V.view = m.view;
    renderViewer();
  } else if (m.type === "force") {
    if (!V.follow) toast("발표자가 모두의 화면을 발표 화면으로 맞췄습니다");
    V.follow = true;
    V.view = V.presenterView;
    renderViewer();
  } else if (m.type === "ended") {
    endedByPresenter();
  }
}

/* ── 자료 받기 ── */

const refreshReceiving = debounce(() => {
  renderDocList();
  if (["doc"].includes(V.view.kind) && !V.docs.has(V.view.id)) renderViewer();
}, 200);

async function onFileData(data) {
  if (typeof data === "string") {
    const m = JSON.parse(data);
    if (m.type === "file-meta") {
      V.incoming.set(m.id, { meta: m, parts: [], got: 0 });
      V.recvId = m.id;
      renderDocList();
    } else if (m.type === "file-end") {
      const inc = V.incoming.get(m.id);
      if (!inc) return;
      try {
        const buf = await new Blob(inc.parts).arrayBuffer();
        const doc = await openDoc({ ...inc.meta, buf });
        V.docs.set(doc.id, doc);
      } catch (e) {
        toast(e.message || "자료를 열지 못했습니다.");
      }
      V.incoming.delete(m.id);
      renderDocList();
      if ((V.view.kind === "doc" && V.view.id === m.id) || V.memo) renderViewer();
    }
  } else {
    const inc = V.incoming.get(V.recvId);
    if (!inc) return;
    inc.parts.push(data);
    inc.got += data.byteLength;
    refreshReceiving();
  }
}

/* ── 화면 표시 ── */

const viewDoc = (v) => (v.kind === "doc" ? V.docs.get(v.id) : v.kind === "cap" ? V.caps.find((c) => c.id === v.id) : null);
const docKey = (d) => (d.isCap ? "cap:" + d.id : `${d.name}|${d.size}`);
const pageKey = (d, page) => `${docKey(d)}#${page}`;
const sameView = (a, b) => a.kind === b.kind && a.id === b.id && a.page === b.page;

async function renderViewer() {
  await Promise.all([renderMain(), renderSide()]);
}

async function renderMain() {
  const v = V.view;
  const isPage = v.kind === "doc" || v.kind === "cap";
  const d = viewDoc(v);

  $("remoteVideo").hidden = v.kind !== "screen";
  $("vDocWrap").hidden = !(isPage && d);
  $("vEmpty").hidden = isPage ? !!d : v.kind !== "none";
  if (v.kind === "none") $("vEmpty").textContent = "발표자가 화면을 준비하고 있습니다.";
  if (isPage && !d) {
    const inc = V.incoming.get(v.id);
    $("vEmpty").textContent = inc ? `자료 받는 중… ${Math.floor((inc.got / inc.meta.size) * 100)}%` : "자료를 기다리는 중…";
  }

  // 따라가기 / 자유 보기 표시
  $("followBadge").hidden = !V.follow || V.ended;
  $("backBtn").hidden = V.follow || V.ended;
  if (!V.follow) {
    const pv = V.presenterView;
    const pd = viewDoc(pv);
    $("backBtn").textContent =
      "발표 화면으로 돌아가기" + (pv.kind === "doc" && pd ? ` (${pv.page}쪽)` : pv.kind === "screen" ? " (화면 공유)" : "");
  }

  // 페이지 넘기기 (아래 줄 버튼 + 화면 안쪽 양옆 버튼)
  const multi = !!(isPage && d && d.pages > 1);
  $("vNav").hidden = $("ePrev").hidden = $("eNext").hidden = $("ePage").hidden = !multi;
  if (isPage && d) {
    $("vPage").textContent = $("ePage").textContent = `${v.page} / ${d.pages}`;
    $("vPrev").disabled = $("ePrev").disabled = v.page <= 1;
    $("vNext").disabled = $("eNext").disabled = v.page >= d.pages;
  }
  const pane = $("mainPane");
  syncZoom(pane, v.kind === "screen" ? "screen" : isPage && d ? pageKey(d, v.page) : "none");

  // 메모 도구는 페이지(자료·캡처)를 볼 때만
  if (V.memo && !(isPage && d) && !V.side) setMemo(false);
  $("memoBtn").classList.toggle("on", V.memo);

  if (!(isPage && d)) {
    V.ink.key = null;
    return;
  }
  const m = V.full ? 0 : 16;
  const size = await renderPage(d, v.page, $("vDocCanvas"), pane.clientWidth - m, pane.clientHeight - m * 0.75, zoomOf(pane).s);
  if (!size || !sameView(v, V.view)) return;
  V.ink.resize(size.cssW, size.cssH);
  const key = pageKey(d, v.page);
  if (V.ink.key !== key) {
    await V.ink.load(key);
    if (V.active === "main") loadNote();
  }
}

/* ── 나란히 보기 (자료 두 개 동시에) ── */

async function renderSide() {
  const s = V.side;
  const d = s && viewDoc(s);
  $("sidePane").hidden = !d;
  $("viewArea").classList.toggle("split", !!d);
  if (!d) {
    V.inkSide.key = null;
    if (V.active === "side") setActive("main");
    return;
  }
  $("sideName").textContent = d.name;
  $("sideName").title = d.name;
  $("sPage").textContent = `${s.page} / ${d.pages}`;
  $("sPrev").disabled = s.page <= 1;
  $("sNext").disabled = s.page >= d.pages;
  $("sPrev").parentElement.hidden = d.pages <= 1;
  const body = $("sideBody");
  syncZoom($("sidePane"), pageKey(d, s.page));
  const m = V.full ? 0 : 16;
  const size = await renderPage(d, s.page, $("sDocCanvas"), body.clientWidth - m, body.clientHeight - m * 0.75, zoomOf($("sidePane")).s);
  if (!size || V.side !== s) return;
  V.inkSide.resize(size.cssW, size.cssH);
  const key = pageKey(d, s.page);
  if (V.inkSide.key !== key) {
    await V.inkSide.load(key);
    if (V.active === "side") loadNote();
  }
}

function openSide(v) {
  if (!V.allowFree) {
    toast("발표자가 자유 보기를 막아 두었습니다");
    return false;
  }
  V.side = v;
  setActive("side");
  renderViewer();
  return true;
}

function closeSide() {
  V.side = null;
  setActive("main");
  renderViewer();
}

function sidePage(delta) {
  const s = V.side;
  const d = s && viewDoc(s);
  if (!d) return;
  const page = Math.min(Math.max(1, s.page + delta), d.pages);
  if (page === s.page) return;
  V.side = { ...s, page };
  renderSide();
}

// 펜·글 메모·키보드·마우스 휠이 적용될 쪽을 고른다 (나란히 보기일 때만 의미 있음)
function setActive(which) {
  if (which === "side" && !V.side) which = "main";
  const changed = V.active !== which;
  V.active = which;
  $("mainPane").classList.toggle("active", which === "main");
  $("sidePane").classList.toggle("active", which === "side");
  if (changed) loadNote();
}

const activeInk = () => (V.active === "side" && V.side ? V.inkSide : V.ink);
const activeView = () => (V.active === "side" && V.side ? V.side : V.view);
const turnActivePage = (delta) => (V.active === "side" && V.side ? sidePage(delta) : viewerPage(delta));

async function loadNote() {
  const key = activeInk().key;
  $("noteText").value = key ? (await memoStore.get("note:" + key)) || "" : "";
  $("noteText").disabled = !key;
}

// 시청자가 직접 페이지·자료를 바꾸려 할 때
function goFree(v) {
  if (!V.allowFree && !sameView(v, V.presenterView)) {
    toast("발표자가 자유 보기를 막아 두었습니다");
    return false;
  }
  V.follow = sameView(v, V.presenterView);
  V.view = v;
  renderViewer();
  return true;
}

function viewerPage(delta) {
  const v = V.view;
  const d = viewDoc(v);
  if (!d) return;
  const page = Math.min(Math.max(1, v.page + delta), d.pages);
  if (page !== v.page) goFree({ ...v, page });
}

function backToPresenter() {
  V.follow = true;
  V.view = V.presenterView;
  renderViewer();
}

/* ── 자료 목록 ── */

function renderDocList() {
  const ul = $("docList");
  ul.innerHTML = "";
  const ids = new Set([...V.docs.keys(), ...V.incoming.keys()]);
  for (const id of ids) {
    const d = V.docs.get(id);
    const inc = V.incoming.get(id);
    const li = document.createElement("li");
    if (d) {
      li.innerHTML = `<div class="d-name">${esc(d.name)}</div><div class="d-sub">${d.pages}쪽 · ${fmtSize(d.size)}</div>
        <div class="d-actions"><button class="small" data-act="open">열기</button><button class="small" data-act="side">옆에 열기</button><button class="small" data-act="down">내려받기</button></div>`;
      li.querySelector('[data-act="open"]').onclick = () => openFromList({ kind: "doc", id, page: d.lastPage || 1 });
      li.querySelector('[data-act="side"]').onclick = () => openSideFromList({ kind: "doc", id, page: 1 });
      li.querySelector('[data-act="down"]').onclick = () => downloadBlob(new Blob([d.buf], { type: d.mime }), d.name);
    } else {
      li.innerHTML = `<div class="d-name">${esc(inc.meta.name)}</div><div class="d-sub">받는 중… ${Math.floor((inc.got / inc.meta.size) * 100)}%</div>`;
    }
    ul.appendChild(li);
  }
  if (!ids.size) ul.innerHTML = `<li class="empty-li">발표자가 올린 자료가 여기에 표시됩니다.</li>`;
  $("docCount").hidden = !V.docs.size;
  $("docCount").textContent = V.docs.size;

  const cl = $("capList");
  cl.innerHTML = "";
  for (const c of V.caps) {
    const li = document.createElement("li");
    li.innerHTML = `<div class="d-name">${esc(c.name)}</div>
      <div class="d-actions"><button class="small" data-act="open">열기</button><button class="small" data-act="side">옆에 열기</button><button class="small" data-act="del">삭제</button></div>`;
    li.querySelector('[data-act="open"]').onclick = () => openFromList({ kind: "cap", id: c.id, page: 1 });
    li.querySelector('[data-act="side"]').onclick = () => openSideFromList({ kind: "cap", id: c.id, page: 1 });
    li.querySelector('[data-act="del"]').onclick = () => deleteCapture(c);
    cl.appendChild(li);
  }
  if (!V.caps.length) cl.innerHTML = `<li class="empty-li">없음</li>`;
}

function openFromList(v) {
  if (goFree(v)) $("docPanel").hidden = true;
}

function openSideFromList(v) {
  if (openSide(v)) $("docPanel").hidden = true;
}

/* ── 메모 ── */

function setMemo(on) {
  V.memo = on;
  V.ink.setEnabled(on);
  V.inkSide.setEnabled(on);
  $("inkBar").hidden = !on;
  if (!on) $("notePanel").hidden = true;
  $("memoBtn").classList.toggle("on", on);
  $("stage").classList.toggle("memo", on);
}

async function onMemoButton() {
  if (V.memo) return setMemo(false);
  const v = V.view;
  if (V.side && (v.kind !== "screen" || V.active === "side")) return setMemo(true);
  if (v.kind === "screen") return captureForMemo();
  if (viewDoc(v)) return setMemo(true);
  toast("메모할 화면이 아직 없습니다");
}

// 화면 공유는 계속 바뀌므로 지금 장면을 캡처해서 그 위에 메모한다
async function captureForMemo() {
  const video = $("remoteVideo");
  if (!video.videoWidth) return toast("아직 화면이 표시되지 않았습니다");
  const c = document.createElement("canvas");
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  c.getContext("2d").drawImage(video, 0, 0);
  const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
  const buf = await blob.arrayBuffer();
  const now = new Date();
  const name = `캡처 ${now.toLocaleTimeString("ko-KR", { hour12: false })}`;
  const doc = await openDoc({ id: "c" + now.getTime(), name, mime: "image/png", buf });
  doc.isCap = true;
  V.caps.push(doc);
  memoStore.set(`cap:${V.room}:${doc.id}`, { id: doc.id, name, buf });
  renderDocList();
  if (V.allowFree && openSide({ kind: "cap", id: doc.id, page: 1 })) {
    setMemo(true);
    toast("현재 화면을 캡처해 옆에 열었습니다. 그 위에 메모하세요");
  } else {
    toast("캡처를 저장했습니다 (📄 자료 > 내 캡처)");
  }
}

async function loadCaptures() {
  const keys = await memoStore.keys(`cap:${V.room}:`);
  for (const k of keys) {
    const rec = await memoStore.get(k);
    if (!rec || V.caps.some((c) => c.id === rec.id)) continue;
    try {
      const doc = await openDoc({ id: rec.id, name: rec.name, mime: "image/png", buf: rec.buf });
      doc.isCap = true;
      V.caps.push(doc);
    } catch {}
  }
  V.caps.sort((a, b) => a.id.localeCompare(b.id));
  renderDocList();
}

async function deleteCapture(c) {
  if (!confirm(`${c.name}과(와) 그 위의 메모를 삭제할까요?`)) return;
  V.caps = V.caps.filter((x) => x !== c);
  await memoStore.del(`cap:${V.room}:${c.id}`);
  await memoStore.del("ink:" + pageKey(c, 1));
  await memoStore.del("note:" + pageKey(c, 1));
  if (V.side?.kind === "cap" && V.side.id === c.id) closeSide();
  if (V.view.kind === "cap" && V.view.id === c.id) backToPresenter();
  renderDocList();
}

// 페이지 + 손글씨 (+ 글 메모)를 한 장의 이미지로 저장
async function saveMemoPng() {
  const side = V.active === "side" && V.side;
  const view = activeView();
  const d = viewDoc(view);
  if (!d) return toast("저장할 자료 페이지가 없습니다");
  const page = $(side ? "sDocCanvas" : "vDocCanvas");
  const ink = $(side ? "sInkCanvas" : "inkCanvas");
  const note = $("noteText").value.trim();
  const noteH = note ? Math.round(page.width * 0.04) * (note.split("\n").length + 1) + 40 : 0;
  const out = document.createElement("canvas");
  out.width = page.width;
  out.height = page.height + noteH;
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(page, 0, 0);
  ctx.drawImage(ink, 0, 0, page.width, page.height);
  if (note) {
    const fs = Math.round(page.width * 0.025);
    ctx.fillStyle = "#222";
    ctx.font = `${fs}px sans-serif`;
    note.split("\n").forEach((line, i) => ctx.fillText(line, 24, page.height + 30 + fs * 1.5 * (i + 1)));
  }
  const blob = await new Promise((ok) => out.toBlob(ok, "image/png"));
  const base = d.name.replace(/\.[^.]+$/, "");
  downloadBlob(blob, `${base}${d.pages > 1 ? `-${view.page}쪽` : ""}-메모.png`);
}

const saveNote = debounce(() => {
  const key = activeInk().key;
  if (key) memoStore.set("note:" + key, $("noteText").value);
}, 400);

/* ── 기타 ── */

function endedByPresenter() {
  if (V.ended) return;
  V.ended = true;
  V.poller?.stop();
  V.pc?.close();
  V.follow = false;
  if (V.view.kind === "screen") V.view = { kind: "none" };
  const hasDocs = V.docs.size || V.caps.length;
  setViewerStatus(
    "발표가 종료되었습니다." +
      (hasDocs ? "\n받은 자료는 이 창을 닫기 전까지 볼 수 있습니다.\n필요한 자료는 📄 자료에서 내려받으세요. (메모는 이 기기에 저장됨)" : ""),
    true,
    !!hasDocs
  );
  renderViewer();
}

function setTitle(t) {
  $("vTitle").textContent = t || "";
  document.title = t ? `${t} - 발표 화면 공유` : "발표 화면 공유";
}

function setViewerStatus(text, withHome = false, withStay = false) {
  const el = $("viewerStatus");
  el.innerHTML = "";
  const p = document.createElement("p");
  p.textContent = text;
  el.appendChild(p);
  if (withStay) {
    const b = document.createElement("button");
    b.className = "primary";
    b.textContent = "받은 자료 계속 보기";
    b.onclick = () => {
      el.hidden = true;
      $("docPanel").hidden = false;
      renderDocList();
    };
    el.appendChild(b);
  }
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

/* ── 꽉 찬 화면 · 메뉴 ── */

function lsGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {}
}

const isTouchUi = () => matchMedia("(pointer: coarse)").matches;

// 휴대폰·태블릿이나 꽉 찬 화면이면: 추가 기능은 메뉴 버튼 목록으로, 페이지 넘기기는 화면 안쪽으로
function updateLayout() {
  const drawer = isTouchUi() || V.full;
  const stage = $("stage");
  stage.classList.toggle("inside-nav", drawer);
  $("menuWrap").hidden = !drawer;
  const ctl = $("viewerControls");
  if (drawer && ctl.parentElement !== $("menuWrap")) $("menuWrap").insertBefore(ctl, $("menuBtn"));
  const bottom = document.querySelector(".viewer-bottom");
  if (!drawer && ctl.parentElement !== bottom) {
    bottom.appendChild(ctl);
    setMenu(false);
  }
}

function setMenu(open) {
  $("menuWrap").classList.toggle("open", open);
  $("menuBtn").setAttribute("aria-expanded", open);
  $("menuBtn").textContent = open ? "✕" : "☰";
}

function setMenuSide(left) {
  $("stage").classList.toggle("menu-left", left);
  $("menuSideBtn").querySelector(".lbl").textContent = left ? " 메뉴를 오른쪽으로" : " 메뉴를 왼쪽으로";
  lsSet("menuSide", left ? "left" : "right");
}

// 꽉 찬 화면: 제목 줄·아래 줄을 없애 자료가 화면 전체를 쓰게 한다.
// 브라우저 전체 화면도 함께 요청하되(PC·안드로이드·iPad), 지원하지 않는 iPhone에서도 화면 배치는 꽉 차게 바뀐다.
function setFull(on) {
  V.full = on;
  $("stage").classList.toggle("full", on);
  $("fsBtn").querySelector(".lbl").textContent = on ? " 꽉 찬 화면 끝내기" : " 꽉 찬 화면";
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  const el = $("stage");
  if (on && !fsEl) {
    try {
      const r = (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el);
      r?.catch?.(() => {});
    } catch {}
  } else if (!on && fsEl) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  }
  setMenu(false);
  updateLayout();
  resetZoom($("mainPane"));
  resetZoom($("sidePane"));
}

// PC에서 Esc로 전체 화면을 빠져나오면 꽉 찬 화면도 끝낸다.
// 휴대폰·태블릿은 펜슬·쓸어내리기로 전체 화면만 풀릴 수 있어 꽉 찬 배치는 유지한다.
function onFullscreenChange() {
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (!fsEl && V.full && !isTouchUi()) setFull(false);
}

/* ── 확대·이동 ── */

const ZOOM_MAX = 5;
const zoomOf = (pane) => (pane._z ??= { s: 1, x: 0, y: 0 });
const zoomTarget = (pane) => [...pane.querySelectorAll(".zoomable")].find((el) => !el.hidden);

function applyZoom(pane) {
  const z = zoomOf(pane);
  const el = zoomTarget(pane);
  if (el) {
    // 확대한 내용이 화면 밖으로 너무 나가지 않게
    const box = el.parentElement;
    const mx = Math.max(0, (el.offsetWidth * z.s - box.clientWidth) / 2);
    const my = Math.max(0, (el.offsetHeight * z.s - box.clientHeight) / 2);
    z.x = Math.min(mx, Math.max(-mx, z.x));
    z.y = Math.min(my, Math.max(-my, z.y));
    el.style.transform = z.s > 1 ? `translate(${z.x}px, ${z.y}px) scale(${z.s})` : "";
  }
  pane.querySelector(".zoom-reset").hidden = z.s <= 1.01;
}

function resetZoom(pane) {
  pane._z = { s: 1, x: 0, y: 0 };
  pane.querySelectorAll(".zoomable").forEach((el) => (el.style.transform = ""));
  pane.querySelector(".zoom-reset").hidden = true;
}

// 다른 페이지·화면으로 바뀌거나 칸 크기가 바뀌면 확대를 푼다
function syncZoom(pane, key) {
  const k = `${key}@${pane.clientWidth}x${pane.clientHeight}`;
  if (pane._zkey !== k) {
    pane._zkey = k;
    resetZoom(pane);
  }
}

// 화면 위 한 점(px, py)을 기준으로 배율을 s로
function zoomAt(pane, s, px, py) {
  const z = zoomOf(pane);
  const el = zoomTarget(pane);
  if (!el) return;
  const r = el.parentElement.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  s = Math.min(ZOOM_MAX, Math.max(1, s));
  z.x = px - cx - ((px - cx - z.x) * s) / z.s;
  z.y = py - cy - ((py - cy - z.y) * s) / z.s;
  z.s = s;
  applyZoom(pane);
}

// 한 칸(발표 화면 칸·나란히 보기 칸)의 손가락·마우스 조작
//  - 두 손가락 벌리기/오므리기: 확대·축소 (메모 중에도 가능)
//  - 확대한 상태에서 한 손가락: 원하는 부분으로 이동
//  - 손가락 두 번 탭: 그 자리 2.5배 확대 / 다시 두 번 탭하면 원래 크기 (펜슬 탭은 제외)
//  - 확대하지 않은 상태에서 화면 안쪽 어디서든 좌우로 밀기: 페이지 넘기기
//    (화면 맨 가장자리에서 시작한 밀기는 브라우저 뒤로 가기 제스처와 겹쳐 무시)
function enableTouchView(pane, ink, onSwipe, rerender) {
  const pts = new Map();
  let base = null;
  let gesture = null; // { x0, y0, multi, moved, startS }
  let lastTap = null;
  let sharpen;

  const rebase = () => {
    const z = zoomOf(pane);
    const a = [...pts.values()];
    if (a.length >= 2) {
      base = { ...z, d: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1, mx: (a[0].x + a[1].x) / 2, my: (a[0].y + a[1].y) / 2 };
    } else if (a.length === 1) {
      base = { ...z, d: 0, mx: a[0].x, my: a[0].y };
    } else base = null;
  };
  const afterZoom = () => {
    // 확대가 끝나면 그 배율에 맞춰 다시 그려 글자를 선명하게
    clearTimeout(sharpen);
    sharpen = setTimeout(() => zoomTarget(pane)?.tagName !== "VIDEO" && rerender(), 250);
  };

  pane.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, .pane-head")) return;
    if (e.pointerType === "pen") return; // 펜슬은 메모 전용
    if (e.pointerType === "mouse") {
      gesture = { x0: e.clientX, y0: e.clientY, multi: false, moved: false, startS: zoomOf(pane).s, mouse: true };
      return;
    }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) gesture = { x0: e.clientX, y0: e.clientY, multi: false, moved: false, startS: zoomOf(pane).s };
    else if (gesture) {
      gesture.multi = true;
      if (V.memo) ink.cancelTouch();
    }
    rebase();
  });

  pane.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId) || !base) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const z = zoomOf(pane);
    const a = [...pts.values()];
    if (a.length >= 2) {
      const d = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
      const mx = (a[0].x + a[1].x) / 2;
      const my = (a[0].y + a[1].y) / 2;
      const el = zoomTarget(pane);
      if (!el) return;
      const r = el.parentElement.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const s = Math.min(ZOOM_MAX, Math.max(1, (base.s * d) / base.d));
      // 두 손가락 사이의 내용이 손가락을 따라 움직이도록
      z.x = mx - cx - ((base.mx - cx - base.x) * s) / base.s;
      z.y = my - cy - ((base.my - cy - base.y) * s) / base.s;
      z.s = s;
      gesture && (gesture.moved = true);
      applyZoom(pane);
    } else if (base.s > 1 && (!V.memo || ink.penSeen)) {
      // 확대 상태에서 한 손가락으로 끌어 이동 (손가락으로 메모 중일 땐 그리기 우선)
      z.x = base.x + e.clientX - base.mx;
      z.y = base.y + e.clientY - base.my;
      if (gesture && Math.hypot(e.clientX - gesture.x0, e.clientY - gesture.y0) > 8) gesture.moved = true;
      applyZoom(pane);
    }
  });

  const end = (e) => {
    const g = gesture;
    if (e.pointerType === "mouse") {
      gesture = null;
      if (!g?.mouse || V.memo) return;
      const dx = e.clientX - g.x0;
      const dy = e.clientY - g.y0;
      if (zoomOf(pane).s <= 1.01 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) onSwipe(dx < 0 ? 1 : -1);
      return;
    }
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    rebase();
    if (pts.size) return; // 아직 다른 손가락이 닿아 있음
    gesture = null;
    if (!g) return;
    if (g.multi) return afterZoom();
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;
    const z = zoomOf(pane);
    // 좌우로 밀어 넘기기: 확대하지 않았을 때, 메모 중이 아닐 때, 가장자리에서 시작하지 않았을 때
    const fromEdge = g.x0 < 24 || g.x0 > window.innerWidth - 24;
    if (e.type === "pointerup" && !V.memo && g.startS <= 1.01 && z.s <= 1.01 && !fromEdge) {
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        lastTap = null;
        return onSwipe(dx < 0 ? 1 : -1);
      }
    }
    // 두 번 탭 확대
    if (e.type === "pointerup" && !V.memo && Math.hypot(dx, dy) < 12 && zoomTarget(pane)) {
      const now = performance.now();
      if (lastTap && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
        lastTap = null;
        if (z.s > 1.01) {
          resetZoom(pane);
          rerender();
        } else {
          zoomAt(pane, 2.5, e.clientX, e.clientY);
          afterZoom();
        }
        return;
      }
      lastTap = { t: now, x: e.clientX, y: e.clientY };
    }
    if (g.moved && z.s > 1.01) afterZoom();
  };
  pane.addEventListener("pointerup", end);
  pane.addEventListener("pointercancel", end);

  // PC: Ctrl+휠(터치패드 두 손가락 벌리기 포함)로 자료만 확대·축소
  pane.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey || !zoomTarget(pane)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      zoomAt(pane, zoomOf(pane).s * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
      afterZoom();
    },
    { passive: false }
  );
}

function startIdleTimer() {
  // 마우스를 움직이지 않으면 조작 버튼 숨김 (메모·자료 창이 열려 있을 땐 유지)
  const stage = $("stage");
  let t;
  const wake = () => {
    stage.classList.remove("idle");
    clearTimeout(t);
    t = setTimeout(() => {
      if (!V.memo && $("docPanel").hidden && !$("menuWrap").classList.contains("open")) stage.classList.add("idle");
    }, 3000);
  };
  ["mousemove", "touchstart", "keydown", "pointerdown"].forEach((ev) => stage.addEventListener(ev, wake));
  wake();
}

function toggleFullscreen(el, video) {
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  } else if (el.requestFullscreen) {
    el.requestFullscreen().catch(() => video?.webkitEnterFullscreen?.());
  } else if (el.webkitRequestFullscreen) {
    el.webkitRequestFullscreen();
  } else {
    video?.webkitEnterFullscreen?.(); // iPhone Safari: 영상 요소만 전체 화면 지원
  }
}

// 좌우로 밀어서 페이지 넘기기 (메모 중이 아닐 때)
function enableSwipe(el, onSwipe) {
  let x0 = null;
  let y0 = null;
  el.addEventListener("pointerdown", (e) => {
    if (V.memo || e.pointerType === "pen") return; // 펜은 넘기기에 쓰지 않음
    x0 = e.clientX;
    y0 = e.clientY;
  });
  el.addEventListener("pointerup", (e) => {
    if (x0 === null) return;
    const dx = e.clientX - x0;
    const dy = e.clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) onSwipe(dx < 0 ? 1 : -1);
  });
}

// 마우스 휠로 페이지 넘기기. 한 번 굴리는 동작(연속된 휠 이벤트 묶음)에 한 쪽만 넘어간다.
// 터치패드의 관성 스크롤로 여러 쪽이 한꺼번에 넘어가지 않도록, 휠이 멈추거나 0.6초가 지나야 다음 쪽으로.
function enableWheel(el, onTurn) {
  let acc = 0;
  let locked = false;
  let lockedAt = 0;
  let idle;
  el.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey) return; // Ctrl+휠(확대·축소)은 그대로
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1; // 줄·쪽 단위 휠 보정
      const dy = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY * unit : 0;
      clearTimeout(idle);
      idle = setTimeout(() => {
        locked = false;
        acc = 0;
      }, 200);
      if (locked && performance.now() - lockedAt < 600) return;
      locked = false;
      acc += dy;
      if (Math.abs(acc) >= 50) {
        onTurn(acc > 0 ? 1 : -1);
        acc = 0;
        locked = true;
        lockedAt = performance.now();
      }
    },
    { passive: false }
  );
}

/* ───────────────────────── 공통 / 이벤트 ───────────────────────── */

function homeError(text) {
  const e = $("homeError");
  e.textContent = text;
  e.hidden = false;
}

// 홈
$("startBtn").onclick = startPresenting;
$("joinBtn").onclick = () => joinRoom($("codeInput").value);
$("codeInput").addEventListener("keydown", (e) => e.key === "Enter" && joinRoom(e.target.value));

// 발표자
$("shareBtn").onclick = shareScreen;
$("addDocBtn").onclick = () => $("docInput").click();
$("docInput").onchange = (e) => {
  addDocs([...e.target.files]);
  e.target.value = "";
};
$("pauseBtn").onclick = () => setPaused(!P.paused);
$("qualitySel").onchange = (e) => {
  P.quality = e.target.value;
  applyQualityAll();
};
$("allowFree").onchange = (e) => {
  P.allowFree = e.target.checked;
  broadcast(stateMsg());
  toast(P.allowFree ? "시청자가 자료를 자유롭게 넘겨 볼 수 있습니다" : "시청자 화면을 발표 화면에 고정했습니다");
};
$("forceBtn").onclick = () => {
  broadcast({ type: "force" });
  toast("모든 시청자 화면을 발표 화면으로 맞췄습니다");
};
$("pPrev").onclick = () => gotoPage(-1);
$("pNext").onclick = () => gotoPage(1);
$("pFsBtn").onclick = () => toggleFullscreen($("pStage"));
$("endBtn").onclick = endPresenting;
$("copyLinkBtn").onclick = async () => {
  try {
    await navigator.clipboard.writeText(shareLink());
    toast("시청 링크를 복사했습니다");
  } catch {
    toast(shareLink());
  }
};
enableSwipe($("pStage"), gotoPage);

// 키보드: 발표 리모컨(클리커)은 PageDown/PageUp 키를 보낸다
document.addEventListener("keydown", (e) => {
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
  const next = ["ArrowRight", "ArrowDown", "PageDown", " "].includes(e.key);
  const prev = ["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key);
  if (!next && !prev) return;
  if (!$("presenter").hidden && P.view.kind === "doc") {
    e.preventDefault();
    gotoPage(next ? 1 : -1);
  } else if (!$("viewer").hidden && viewDoc(activeView())) {
    e.preventDefault();
    turnActivePage(next ? 1 : -1);
  }
});

// 시청자
V.ink = new Ink($("inkCanvas"));
V.inkSide = new Ink($("sInkCanvas"));
$("sPrev").onclick = () => sidePage(-1);
$("sNext").onclick = () => sidePage(1);
$("sideClose").onclick = closeSide;
// 누른(펜을 댄) 쪽이 메모·키보드·휠 대상이 된다
$("mainPane").addEventListener("pointerdown", () => setActive("main"), true);
$("sidePane").addEventListener("pointerdown", () => setActive("side"), true);
$("vPrev").onclick = () => viewerPage(-1);
$("vNext").onclick = () => viewerPage(1);
$("backBtn").onclick = backToPresenter;
$("memoBtn").onclick = onMemoButton;
$("docsBtn").onclick = () => {
  renderDocList();
  $("docPanel").hidden = !$("docPanel").hidden;
};
$("docPanelClose").onclick = () => ($("docPanel").hidden = true);
document.querySelectorAll("#inkBar .swatch").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll("#inkBar .swatch").forEach((x) => x.classList.toggle("active", x === b));
    V.ink.tool = V.inkSide.tool = { color: b.dataset.color, hl: !!b.dataset.hl };
  };
});
$("undoBtn").onclick = () => activeInk().undo();
$("clearBtn").onclick = () => confirm("이 페이지의 손글씨 메모를 모두 지울까요?") && activeInk().clear();
$("noteBtn").onclick = () => {
  $("notePanel").hidden = !$("notePanel").hidden;
  if (!$("notePanel").hidden) $("noteText").focus();
};
$("noteText").oninput = saveNote;
$("savePngBtn").onclick = saveMemoPng;
$("inkCloseBtn").onclick = () => setMemo(false);
$("fsBtn").onclick = () => setFull(!V.full);
$("fullExit").onclick = () => setFull(false);
document.addEventListener("fullscreenchange", onFullscreenChange);
document.addEventListener("webkitfullscreenchange", onFullscreenChange);
$("menuBtn").onclick = () => setMenu(!$("menuWrap").classList.contains("open"));
$("menuSideBtn").onclick = () => setMenuSide(!$("stage").classList.contains("menu-left"));
// 메뉴 항목을 누르면 목록을 닫는다 (반응 이모지는 여러 번 누를 수 있게 열어 둠)
$("viewerControls").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b && !b.classList.contains("react") && b.id !== "menuSideBtn") setMenu(false);
});
// 메뉴 바깥을 누르면 닫기
$("stage").addEventListener("pointerdown", (e) => !e.target.closest("#menuWrap") && setMenu(false), true);
$("ePrev").onclick = () => viewerPage(-1);
$("eNext").onclick = () => viewerPage(1);
document.querySelectorAll(".zoom-reset").forEach((b) => {
  b.onclick = () => {
    const pane = b.closest(".pane");
    resetZoom(pane);
    pane === $("sidePane") ? renderSide() : renderMain();
  };
});
setMenuSide(lsGet("menuSide") === "left");
matchMedia("(pointer: coarse)").addEventListener?.("change", updateLayout);
updateLayout();
$("leaveBtn").onclick = () => {
  leaveRoom();
  location.href = HOME_URL;
};
$("unmuteBtn").onclick = () => {
  $("remoteVideo").muted = false;
  $("unmuteBtn").hidden = true;
  $("menuBtn").classList.remove("dot");
};
document.querySelectorAll(".react").forEach((b) => {
  b.onclick = () => {
    sendJson(V.ctrl, { type: "reaction", emoji: b.dataset.emoji });
    b.disabled = true;
    setTimeout(() => (b.disabled = false), 800);
  };
});
// 손가락: 두 손가락 벌려 확대·한 손가락 이동·두 번 탭 확대 / 확대 안 했을 땐 화면 어디서든 좌우로 밀어 넘기기
enableTouchView($("mainPane"), V.ink, viewerPage, () => renderMain());
enableTouchView($("sidePane"), V.inkSide, sidePage, () => renderSide());
// iPad Safari: 페이지 전체가 확대되는 기본 제스처 막기 (자료만 확대)
["gesturestart", "gesturechange"].forEach((t) => $("stage").addEventListener(t, (e) => e.preventDefault(), { passive: false }));
// PC: 마우스 휠로 페이지 넘기기
enableWheel($("mainPane"), (d) => (setActive("main"), viewDoc(V.view) && viewerPage(d)));
enableWheel($("sidePane"), (d) => (setActive("side"), sidePage(d)));
enableWheel($("pStage"), gotoPage);
// 메모 중에는 페이지 바깥에서 시작한 펜 획도 iPad의 전체 화면 해제·스크롤 제스처로 처리되지 않게
$("stage").addEventListener(
  "touchmove",
  (e) => V.memo && e.cancelable && !e.target.closest(".note-panel, .doc-panel") && e.preventDefault(),
  { passive: false }
);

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
