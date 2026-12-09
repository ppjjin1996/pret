// 자료(PDF·이미지) 열기와 선명한 렌더링
// 시청자 기기에서 원본 PDF를 직접 그리므로 화면 공유보다 글자가 훨씬 선명하다.

const PDFJS_BASE = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/";
let pdfjsReady = null;

function loadPdfJs() {
  pdfjsReady ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = PDFJS_BASE + "pdf.min.js";
    s.onload = () => {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_BASE + "pdf.worker.min.js";
      resolve(window.pdfjsLib);
    };
    s.onerror = () => {
      pdfjsReady = null;
      reject(new Error("PDF 뷰어를 불러오지 못했습니다. 인터넷 연결을 확인하세요."));
    };
    document.head.appendChild(s);
  });
  return pdfjsReady;
}

const isPdf = (mime, name) => mime === "application/pdf" || /\.pdf$/i.test(name || "");

// { id, name, mime, buf } → 문서 객체 (pages, kind, size …)
async function openDoc({ id, name, mime, buf }) {
  const doc = { id, name, mime, buf, size: buf.byteLength, lastPage: 1 };
  if (isPdf(mime, name)) {
    const lib = await loadPdfJs();
    // pdf.js가 버퍼를 작업자 스레드로 넘기며 비워 버리므로 복사본을 넘긴다
    doc.pdf = await lib.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
    doc.kind = "pdf";
    doc.pages = doc.pdf.numPages;
  } else if (/^image\//.test(mime)) {
    doc.img = await createImageBitmap(new Blob([buf], { type: mime }));
    doc.kind = "image";
    doc.pages = 1;
  } else {
    throw new Error(`${name}: PDF 또는 이미지 파일만 올릴 수 있습니다.`);
  }
  return doc;
}

const renderTokens = new WeakMap();

// 문서의 n쪽을 boxW×boxH 안에 꽉 차게(비율 유지) 그린다. 화면 배율에 맞춰 고해상도로 그림.
// 결과 { cssW, cssH } — 더 새로운 렌더링이 시작돼 취소되면 null
async function renderPage(doc, n, canvas, boxW, boxH, zoom = 1) {
  const token = {};
  renderTokens.set(canvas, token);

  let w, h, page;
  if (doc.kind === "pdf") {
    page = await doc.pdf.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    w = vp.width;
    h = vp.height;
  } else {
    w = doc.img.width;
    h = doc.img.height;
  }
  const s = Math.min(boxW / w, boxH / h);
  const cssW = Math.max(1, Math.floor(w * s));
  const cssH = Math.max(1, Math.floor(h * s));
  // 손가락으로 확대해도 선명하도록 최소 2배(확대 중이면 확대 배율만큼 더), 단 메모리 한도(약 1,600만 화소) 안에서
  let q = Math.max((window.devicePixelRatio || 1) * zoom, 2);
  if (cssW * cssH * q * q > 16e6) q = Math.sqrt(16e6 / (cssW * cssH));

  const tmp = document.createElement("canvas");
  tmp.width = Math.round(cssW * q);
  tmp.height = Math.round(cssH * q);
  const tctx = tmp.getContext("2d");
  if (doc.kind === "pdf") {
    const viewport = page.getViewport({ scale: (cssW * q) / w });
    await page.render({ canvasContext: tctx, viewport }).promise;
  } else {
    tctx.imageSmoothingQuality = "high";
    tctx.drawImage(doc.img, 0, 0, tmp.width, tmp.height);
  }
  if (renderTokens.get(canvas) !== token) return null; // 그 사이 다른 페이지로 바뀜

  canvas.width = tmp.width;
  canvas.height = tmp.height;
  canvas.style.width = cssW + "px";
  canvas.style.height = cssH + "px";
  canvas.getContext("2d").drawImage(tmp, 0, 0);
  return { cssW, cssH };
}

function downloadBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + "MB" : Math.max(1, Math.round(n / 1024)) + "KB");
