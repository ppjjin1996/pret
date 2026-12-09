// 시청자 메모: 페이지 위 손글씨(펜·형광펜) + 페이지별 글 메모
// 메모는 이 기기(브라우저)에만 저장되며, 같은 자료를 다시 열면 그대로 보인다.

// IndexedDB 간단 저장소 (사용할 수 없으면 메모리에만 보관)
const memoStore = (() => {
  const mem = new Map();
  let dbp = null;
  function db() {
    dbp ??= new Promise((resolve, reject) => {
      try {
        const r = indexedDB.open("screen-share-memo", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("kv");
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      } catch (e) {
        reject(e);
      }
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction("kv", mode);
      const req = fn(t.objectStore("kv"));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
    });
  }
  return {
    async get(k) {
      try {
        const v = await tx("readonly", (s) => s.get(k));
        return v === undefined ? mem.get(k) : v;
      } catch {
        return mem.get(k);
      }
    },
    async set(k, v) {
      mem.set(k, v);
      try {
        await tx("readwrite", (s) => s.put(v, k));
      } catch {}
    },
    async del(k) {
      mem.delete(k);
      try {
        await tx("readwrite", (s) => s.delete(k));
      } catch {}
    },
    async keys(prefix) {
      let all;
      try {
        all = await tx("readonly", (s) => s.getAllKeys());
      } catch {
        all = [...mem.keys()];
      }
      return all.filter((k) => typeof k === "string" && k.startsWith(prefix));
    },
  };
})();

class Ink {
  constructor(canvas) {
    this.c = canvas;
    this.ctx = canvas.getContext("2d");
    this.key = null;
    this.strokes = [];
    this.cur = null;
    this.tool = { color: "#e5484d", hl: false };
    this.penSeen = false; // 애플펜슬 등 펜을 한 번이라도 쓰면 손가락·손바닥 터치는 그리기에서 제외
    this.activeId = null;
    this.setEnabled(false);

    canvas.addEventListener("pointerdown", (e) => this.down(e));
    canvas.addEventListener("pointermove", (e) => this.move(e));
    canvas.addEventListener("pointerup", (e) => this.up(e));
    canvas.addEventListener("pointercancel", (e) => this.up(e));
    // iPad Safari는 touch-action만으로는 쓸어내리기(전체 화면 해제)·스크롤·확대 제스처를 다 막지 못한다.
    // 메모 중에는 터치 이벤트의 기본 동작을 직접 막아 펜 획이 제스처로 처리되지 않게 한다.
    const block = (e) => this.enabled && e.cancelable && e.preventDefault();
    ["touchstart", "touchmove", "touchend", "gesturestart", "gesturechange"].forEach((t) =>
      canvas.addEventListener(t, block, { passive: false })
    );
  }

  setEnabled(on) {
    this.enabled = on;
    this.c.style.pointerEvents = on ? "auto" : "none";
    this.c.style.touchAction = on ? "none" : "auto"; // 그리는 동안 화면이 움직이지 않게
    this.c.style.cursor = on ? "crosshair" : "default";
  }

  async load(key) {
    this.key = key;
    this.cur = null;
    const strokes = (await memoStore.get("ink:" + key)) || [];
    if (this.key !== key) return; // 그 사이 다른 페이지로 이동
    this.strokes = strokes;
    this.redraw();
  }

  resize(cssW, cssH) {
    const q = Math.min(window.devicePixelRatio || 1, 3);
    this.c.width = Math.round(cssW * q);
    this.c.height = Math.round(cssH * q);
    this.c.style.width = cssW + "px";
    this.c.style.height = cssH + "px";
    this.redraw();
  }

  point(e) {
    const r = this.c.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  }

  down(e) {
    if (!this.enabled || !this.key) return;
    e.preventDefault();
    if (e.pointerType === "pen") this.penSeen = true;
    if (this.penSeen && e.pointerType === "touch") return; // 펜 사용 중 손바닥·손가락 무시
    if (this.cur) return; // 이미 다른 포인터로 그리는 중
    this.activeId = e.pointerId;
    try {
      this.c.setPointerCapture(e.pointerId);
    } catch {}
    this.curType = e.pointerType;
    this.cur = { color: this.tool.color, hl: this.tool.hl, w: this.tool.hl ? 0.022 : 0.004, pts: [this.point(e)] };
    this.redraw();
  }

  move(e) {
    if (!this.cur || e.pointerId !== this.activeId) return;
    e.preventDefault();
    // 펜슬은 화면 갱신보다 촘촘하게 위치를 보내므로 묶인 이벤트까지 모두 써서 선을 매끄럽게
    const evs = e.getCoalescedEvents?.() || [];
    for (const ev of evs.length ? evs : [e]) this.cur.pts.push(this.point(ev));
    this.redraw();
  }

  up(e) {
    if (!this.cur || (e && e.pointerId !== this.activeId)) return;
    this.activeId = null;
    if (this.cur.pts.length === 1) this.cur.pts.push(this.cur.pts[0]); // 점 찍기
    this.strokes.push(this.cur);
    this.cur = null;
    this.save();
  }

  // 손가락으로 그리던 중 두 번째 손가락이 닿으면(확대 제스처) 그리던 획을 버린다
  cancelTouch() {
    if (!this.cur || this.curType !== "touch") return;
    this.cur = null;
    this.activeId = null;
    this.redraw();
  }

  undo() {
    this.strokes.pop();
    this.redraw();
    this.save();
  }

  clear() {
    this.strokes = [];
    this.redraw();
    this.save();
  }

  save() {
    if (this.key) memoStore.set("ink:" + this.key, this.strokes);
  }

  redraw() {
    const { ctx, c } = this;
    ctx.clearRect(0, 0, c.width, c.height);
    for (const s of this.strokes) this.drawStroke(s);
    if (this.cur) this.drawStroke(this.cur);
  }

  drawStroke(s) {
    const { ctx, c } = this;
    ctx.save();
    ctx.globalAlpha = s.hl ? 0.38 : 1;
    ctx.strokeStyle = s.color;
    ctx.lineWidth = Math.max(1, s.w * c.width);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    s.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x * c.width, y * c.height) : ctx.moveTo(x * c.width, y * c.height)));
    ctx.stroke();
    ctx.restore();
  }
}
