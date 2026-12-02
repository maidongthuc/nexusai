// NEXUS AI - chat logic (settings live in settings.js -> window.NexusSettings)
const API_BASE = ""; // same origin as api.py; set e.g. "http://localhost:8008" if served elsewhere
// Conversation history is stored on the server (SQLite), per user.
const LEGACY_KEY = window.NexusAuth.key("nexus_ai_chats"); // where older versions kept chats in the browser

const $ = (id) => document.getElementById(id);
const els = {
  sidebar: $("sidebar"), menuBtn: $("menuBtn"), newChat: $("newChat"), history: $("history"),
  modelInfo: $("modelInfo"), chatTitle: $("chatTitle"), chat: $("chat"),
  welcome: $("welcome"), messages: $("messages"), composer: $("composer"), input: $("input"), sendBtn: $("sendBtn"),
};

let chats = [];               // [{id, title}] newest first (sidebar)
const loaded = new Map();     // id -> messages [{role, content}] already fetched from the server
let currentId = null;
let busy = false;

// ---------- server ----------
async function api(path, opts = {}) {
  const res = await fetch(`${API_BASE}${path}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Error ${res.status}`);
  return data;
}
async function loadChatList() {
  if (!NexusAuth.loggedIn) return;
  try {
    const { conversations } = await api("/api/conversations");
    chats = conversations.map((c) => ({ id: c.id, title: c.title }));
  } catch (err) { console.warn("Could not load history:", err); }
  renderHistory();
}
async function loadMessages(id) {
  if (!loaded.has(id)) loaded.set(id, (await api(`/api/conversations/${encodeURIComponent(id)}`)).messages);
  return loaded.get(id);
}
// One-time move of chats saved in this browser by older versions into the database.
async function importLegacyChats() {
  let old;
  try { old = JSON.parse(localStorage.getItem(LEGACY_KEY)); } catch { return; }
  if (!Array.isArray(old) || !old.length) return;
  const conversations = old.map((c) => ({
    title: c.title || "New chat",
    messages: apiMessages((c.messages || []).filter((m) => m.content && (m.role === "user" || m.role === "assistant"))),
  })).filter((c) => c.messages.length);
  try {
    await api("/api/conversations/import", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ conversations }),
    });
    localStorage.removeItem(LEGACY_KEY);
  } catch (err) { console.warn("Could not import old chats:", err); }
}
// crypto.randomUUID exists only in secure contexts (HTTPS / localhost); fall back when served over plain http://<ip>
const newId = () =>
  (window.crypto && typeof crypto.randomUUID === "function")
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const currentChat = () => chats.find((c) => c.id === currentId);
// Message content is a string, or a list of parts: {type:"text",text} | {type:"image",name,data_url} | {type:"file",name,text}
const textOf = (content) => (typeof content === "string"
  ? content
  : (content || []).filter((p) => p.type === "text").map((p) => p.text).join("\n"));

// ---------- settings ----------
function renderModelInfo() {
  if (!NexusAuth.loggedIn) return; // auth.js shows "Log in to start"
  els.modelInfo.textContent = NexusSettings.isConfigured() ? NexusSettings.get().model.model : "Not configured";
}
function openSettings(tab, message) {
  els.sidebar.classList.remove("open");
  NexusSettings.open(tab, message);
}
NexusSettings.onSave(() => { renderModelInfo(); els.input.focus(); });
$("settingsBtn").addEventListener("click", () => openSettings("model"));

// ---------- rendering ----------
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Model output may contain attacker-controlled text (prompt injection), so it is always sanitized.
// Fail closed: without DOMPurify, show plain text instead of HTML.
function renderMarkdown(text) {
  if (!window.DOMPurify?.sanitize || !window.marked) return `<p style="white-space:pre-wrap">${escapeHtml(text)}</p>`;
  return DOMPurify.sanitize(marked.parse(text), { FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select"] });
}

function addMessageEl(role, content, files = [], convId = null) {
  const wrap = document.createElement("div");
  wrap.className = `msg ${role}`;
  if (role === "user") {
    wrap.innerHTML = '<div class="bubble"></div>';
    renderUserContent(wrap.querySelector(".bubble"), content);
  } else {
    wrap.innerHTML = `
      <div class="avatar"><img src="logo.svg" alt="" /></div>
      <div class="msg-body">
        <div class="name">NEXUS AI</div>
        <div class="tools"></div>
        <div class="bubble"></div>
        <div class="msg-files" hidden></div>
      </div>`;
    wrap.querySelector(".bubble").innerHTML = renderMarkdown(textOf(content));
    renderFiles(wrap.querySelector(".msg-files"), files, convId);
  }
  els.messages.appendChild(wrap);
  scrollToBottom();
  return { bubble: wrap.querySelector(".bubble"), tools: wrap.querySelector(".tools"), filesBox: wrap.querySelector(".msg-files") };
}

// ---------- files the agent created (cards with View / Download) ----------
const isImagePath = (path) => /\.(png|jpe?g|gif|webp)$/i.test(path);
const isPdfPath = (path) => /\.pdf$/i.test(path);
// Word / Excel / PowerPoint: the server converts them to PDF for the View panel (?preview=1)
const isOfficePath = (path) => /\.(docx?|odt|rtf|pptx?|odp|xlsx|xlsm|xls|ods)$/i.test(path);
function fileIcon(path) {
  const ext = (path.split(".").pop() || "").toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "🖼";
  if (["md", "txt", "log"].includes(ext)) return "📄";
  if (ext === "pdf") return "📕";
  if (["csv", "xlsx", "xlsm", "xls", "ods", "tsv"].includes(ext)) return "📊";
  if (["docx", "doc", "odt", "rtf"].includes(ext)) return "📝";
  if (["pptx", "ppt", "odp"].includes(ext)) return "📽";
  if (["html", "htm"].includes(ext)) return "🌐";
  if (["py", "js", "ts", "json", "sql", "sh", "css", "yaml", "yml"].includes(ext)) return "🧩";
  return "📄";
}
function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function renderFiles(box, files, convId) {
  if (!files?.length || !convId) return;
  // v = the version THIS message created (the agent may write the same path again later)
  const url = (f, download) => `${API_BASE}/api/conversations/${encodeURIComponent(convId)}/file?${new URLSearchParams({
    path: f.path, ...(f.version ? { v: String(f.version) } : {}), ...(download ? { download: "1" } : {}),
  })}`;
  files.forEach((f) => {
    const name = f.path.split("/").pop() || f.path;
    if (isImagePath(name)) { // generated image: show it right in the chat, click to enlarge
      const img = document.createElement("img");
      img.className = "gen-image";
      img.src = url(f, false);
      img.alt = name;
      img.loading = "lazy";
      img.addEventListener("click", () => openLightbox(img.src));
      box.appendChild(img);
    } else if (isSvgPath(name)) { // SVG: fetched as text, drawn as an <img> (see svgImage)
      const img = document.createElement("img");
      img.className = "gen-image";
      img.alt = name;
      img.hidden = true;
      svgImage(url(f, false)).then((src) => { img.src = src; img.hidden = false; }).catch(() => img.remove());
      img.addEventListener("click", () => openLightbox(img.src));
      box.appendChild(img);
    }
    const card = document.createElement("div");
    card.className = "file-card";
    card.innerHTML = `
      <span class="fc-icon"></span>
      <span class="fc-meta"><span class="fc-name"></span><span class="fc-sub"></span></span>
      <span class="fc-actions">
        <button type="button" class="fc-btn">View</button>
        <a class="fc-btn primary">⬇ Download</a>
      </span>`;
    card.querySelector(".fc-icon").textContent = fileIcon(name);
    card.querySelector(".fc-name").textContent = name;
    card.querySelector(".fc-name").title = name;
    card.querySelector(".fc-sub").textContent = fmtSize(f.size || 0);
    const [view, download] = card.querySelectorAll(".fc-btn");
    view.addEventListener("click", () => openFilePanel(card, { ...f, name, viewUrl: url(f, false), downloadUrl: url(f, true) }));
    download.href = url(f, true);
    download.download = name;
    box.appendChild(card);
  });
  box.hidden = false;
}

// Right-side panel showing a file's content. Content is text from the server, shown with
// textContent (or sanitized Markdown), so nothing in the file can run as code.
let filePanelRequest = 0;
async function openFilePanel(card, f) {
  document.querySelectorAll(".file-card.active").forEach((c) => c.classList.remove("active"));
  card.classList.add("active");
  $("filePanelIcon").textContent = fileIcon(f.name);
  $("filePanelName").textContent = f.name;
  $("filePanelSub").textContent = fmtSize(f.size || 0);
  const dl = $("filePanelDownload");
  dl.href = f.downloadUrl;
  dl.download = f.name;
  const body = $("filePanelBody");
  closePdf();
  body.classList.remove("fp-full");
  body.innerHTML = '<div class="fp-status">Loading…</div>';
  $("filePanel").hidden = false;

  const request = ++filePanelRequest; // ignore slow responses if another file was opened meanwhile
  if (isPdfPath(f.name)) { // drawn here with PDF.js: works even when the browser downloads PDFs
    body.classList.add("fp-full");
    try {
      await showPdf(body, f.viewUrl, () => request === filePanelRequest);
    } catch (err) {
      if (request !== filePanelRequest) return;
      body.classList.remove("fp-full");
      body.innerHTML = '<div class="fp-status err"></div>';
      body.firstChild.textContent = `⚠ Could not show this PDF (${err.message}). Use Download.`;
    }
    return;
  }
  if (isOfficePath(f.name)) { // converted to PDF on the server (LibreOffice), drawn with PDF.js
    body.innerHTML = '<div class="fp-status">Preparing the preview…</div>';
    body.classList.add("fp-full");
    try {
      await showPdf(body, `${f.viewUrl}&preview=1`, () => request === filePanelRequest);
    } catch (err) {
      if (request !== filePanelRequest) return;
      body.classList.remove("fp-full");
      body.innerHTML = '<div class="fp-status err"></div>';
      body.firstChild.textContent = `⚠ Could not preview this file (${err.message}). Use Download.`;
    }
    return;
  }
  if (isSvgPath(f.name)) {
    try {
      const src = await svgImage(f.viewUrl);
      if (request !== filePanelRequest) return;
      const img = document.createElement("img");
      img.className = "fp-image fp-svg";
      img.src = src;
      img.alt = f.name;
      img.addEventListener("click", () => openLightbox(img.src));
      body.replaceChildren(img);
    } catch (err) {
      if (request !== filePanelRequest) return;
      body.innerHTML = '<div class="fp-status err"></div>';
      body.firstChild.textContent = `⚠ Could not show this SVG (${err.message}). Use Download.`;
    }
    return;
  }
  if (f.binary) { // zip…: no preview in the browser
    body.innerHTML = '<div class="fp-status">No preview for this file type. Use Download.</div>';
    return;
  }
  if (isImagePath(f.name)) {
    const img = document.createElement("img");
    img.className = "fp-image";
    img.src = f.viewUrl;
    img.alt = f.name;
    img.addEventListener("click", () => openLightbox(img.src));
    body.replaceChildren(img);
    return;
  }
  try {
    const res = await fetch(f.viewUrl);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Error ${res.status}`);
    const text = await res.text();
    if (request !== filePanelRequest) return;
    if (isHtmlPath(f.name)) {
      showHtml(body, text);
    } else if (/\.(md|markdown)$/i.test(f.name)) {
      body.innerHTML = `<div class="fp-md">${renderMarkdown(text)}</div>`;
    } else {
      const pre = document.createElement("pre");
      pre.textContent = text;
      body.replaceChildren(pre);
    }
  } catch (err) {
    if (request !== filePanelRequest) return;
    body.innerHTML = '<div class="fp-status err"></div>';
    body.firstChild.textContent = `⚠ ${err.message}`;
  }
}
// ---------- HTML: shown as a page (Preview) or as its source (Code) ----------
// The page runs in a sandboxed iframe WITHOUT allow-same-origin: it gets an opaque origin, so its
// scripts can never read this site's cookies or storage, call its API as the user, or touch the app.
const isHtmlPath = (path) => /\.html?$/i.test(path);
const HTML_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals";
// SVG files are images: the server sends them as plain text (never as a page of this site), and the
// browser draws them from a data: URL in an <img>, where an SVG cannot run scripts or load anything,
// and a data: URL cannot be opened as a page either.
const isSvgPath = (path) => /\.svg$/i.test(path);
const svgCache = new Map();
function svgImage(url) {
  if (!svgCache.has(url)) {
    svgCache.set(url, fetch(url).then(async (res) => {
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Error ${res.status}`);
      return svgDataUrl(await res.text());
    }).catch((err) => { svgCache.delete(url); throw err; }));
  }
  return svgCache.get(url);
}
function svgDataUrl(text) {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml"); // parse only: nothing runs
  const svg = doc.documentElement;
  if (svg.nodeName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) throw new Error("not a valid SVG");
  if (!svg.getAttribute("xmlns")) svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  // an <img> needs a size: take it from the viewBox when the file has none (else 300 x 150)
  const box = (svg.getAttribute("viewBox") || "").split(/[\s,]+/).map(Number);
  if (box.length === 4 && box[2] > 0 && box[3] > 0) {
    if (!parseFloat(svg.getAttribute("width"))) svg.setAttribute("width", box[2]);
    if (!parseFloat(svg.getAttribute("height"))) svg.setAttribute("height", box[3]);
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
}
function showHtml(body, text) {
  body.classList.add("fp-full");
  body.innerHTML = `
    <div class="fp-html-bar" role="tablist">
      <button type="button" class="fp-tab active" data-mode="preview" role="tab" aria-selected="true">Preview</button>
      <button type="button" class="fp-tab" data-mode="code" role="tab" aria-selected="false">Code</button>
    </div>
    <iframe class="fp-html-frame" title="HTML preview" referrerpolicy="no-referrer"></iframe>
    <pre class="fp-html-code" hidden></pre>`;
  const frame = body.querySelector("iframe");
  const code = body.querySelector("pre");
  frame.setAttribute("sandbox", HTML_SANDBOX);
  frame.srcdoc = text;
  code.textContent = text;
  body.querySelectorAll(".fp-tab").forEach((tab) => tab.addEventListener("click", () => {
    const preview = tab.dataset.mode === "preview";
    body.querySelectorAll(".fp-tab").forEach((t) => {
      t.classList.toggle("active", t === tab);
      t.setAttribute("aria-selected", t === tab);
    });
    frame.hidden = !preview;
    code.hidden = preview;
  }));
}

// ---------- PDF viewer (PDF.js, loaded the first time a PDF is opened) ----------
const PDFJS_DIR = "vendor/pdfjs-3.11.174";
let pdfjsReady = null;
let pdfOpen = null; // {destroy} of the PDF in the panel, so the next file starts clean

function closePdf() {
  pdfOpen?.destroy();
  pdfOpen = null;
}
function loadPdfJs() {
  pdfjsReady ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `${PDFJS_DIR}/pdf.min.js`;
    script.onload = () => {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = `${PDFJS_DIR}/pdf.worker.min.js`;
      resolve(window.pdfjsLib);
    };
    script.onerror = () => { pdfjsReady = null; reject(new Error("PDF viewer did not load")); };
    document.head.appendChild(script);
  });
  return pdfjsReady;
}

// Toolbar (page x / n, zoom) + one canvas per page; a page is drawn when it scrolls into view.
async function showPdf(body, url, stillCurrent) {
  const [pdfjsLib, data] = await Promise.all([
    loadPdfJs(),
    fetch(url).then(async (res) => {
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `error ${res.status}`);
      return res.arrayBuffer();
    }),
  ]);
  // isEvalSupported: false = fonts never run generated code (PDF.js security advice)
  const pdf = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
  if (!stillCurrent()) { pdf.destroy(); return; }
  let observer = null;
  pdfOpen = { destroy: () => { observer?.disconnect(); pdf.destroy(); } };

  body.innerHTML = `
    <div class="pdf-toolbar">
      <span class="pdf-pages"><span class="pdf-page">1</span> / ${pdf.numPages}</span>
      <span class="spacer"></span>
      <button type="button" class="ghost-btn small" data-zoom="-1" title="Zoom out">−</button>
      <span class="pdf-zoom">100%</span>
      <button type="button" class="ghost-btn small" data-zoom="1" title="Zoom in">+</button>
      <button type="button" class="ghost-btn small" data-zoom="0" title="Fit width">Fit</button>
    </div>
    <div class="pdf-scroll"></div>`;
  const scroller = body.querySelector(".pdf-scroll");
  const pageLabel = body.querySelector(".pdf-page");
  let zoom = 1; // 1 = fit the panel width

  const layout = async () => {
    observer?.disconnect();
    scroller.replaceChildren();
    body.querySelector(".pdf-zoom").textContent = `${Math.round(zoom * 100)}%`;
    const width = Math.max(200, scroller.clientWidth - 24) * zoom;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: width / base.width });
      const holder = document.createElement("div");
      holder.className = "pdf-pagebox";
      holder.dataset.page = n;
      holder.style.width = `${viewport.width}px`;
      holder.style.height = `${viewport.height}px`;
      scroller.appendChild(holder);
      pages.push({ holder, page, viewport, drawn: false });
    }
    const draw = (p) => {
      if (p.drawn) return;
      p.drawn = true;
      const ratio = window.devicePixelRatio || 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(p.viewport.width * ratio);
      canvas.height = Math.floor(p.viewport.height * ratio);
      canvas.style.width = `${p.viewport.width}px`;
      canvas.style.height = `${p.viewport.height}px`;
      p.holder.appendChild(canvas);
      p.page.render({
        canvasContext: canvas.getContext("2d"),
        viewport: p.viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null,
      }).promise.catch(() => {}); // cancelled when another file is opened
    };
    // the page shown in "x / n": the first one still filling the top third of the panel
    const currentPage = () => pages.find((p) => p.holder.offsetTop + p.holder.offsetHeight > scroller.scrollTop + scroller.clientHeight / 3);
    observer = new IntersectionObserver((entries) => {
      entries.forEach((e) => { if (e.isIntersecting) draw(pages[Number(e.target.dataset.page) - 1]); });
      pageLabel.textContent = currentPage()?.holder.dataset.page || 1;
    }, { root: scroller, rootMargin: "300px 0px" });
    scroller.onscroll = () => { pageLabel.textContent = currentPage()?.holder.dataset.page || pdf.numPages; };
    pages.forEach((p) => observer.observe(p.holder));
  };

  body.querySelectorAll("[data-zoom]").forEach((btn) => btn.addEventListener("click", () => {
    const step = Number(btn.dataset.zoom);
    zoom = step === 0 ? 1 : Math.min(4, Math.max(0.25, Math.round((zoom + step * 0.25) * 100) / 100));
    layout();
  }));
  await layout();
}

function closeFilePanel() {
  closePdf();
  $("filePanel").hidden = true;
  document.querySelectorAll(".file-card.active").forEach((c) => c.classList.remove("active"));
}
$("filePanelClose").addEventListener("click", closeFilePanel);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("filePanel").hidden) closeFilePanel(); });

function renderUserContent(bubble, content) {
  if (typeof content === "string") { bubble.textContent = content; return; }
  const parts = content.filter((p) => p.type !== "text");
  if (parts.length) {
    const box = document.createElement("div");
    box.className = "msg-attachments";
    parts.forEach((p) => {
      if (p.type === "image" && p.data_url) {
        const img = document.createElement("img");
        img.src = p.data_url;
        img.alt = p.name || "image";
        img.title = p.name || "";
        img.addEventListener("click", () => openLightbox(p.data_url));
        box.appendChild(img);
      } else {
        const chip = document.createElement("span");
        chip.className = "file-chip";
        chip.textContent = p.type === "image" ? `🖼 ${p.name} (not stored)` : `📄 ${p.name}`;
        box.appendChild(chip);
      }
    });
    bubble.appendChild(box);
  }
  const text = textOf(content).trim();
  if (text) {
    const t = document.createElement("div");
    t.textContent = text;
    bubble.appendChild(t);
  }
}

function openLightbox(src) {
  const lb = $("lightbox");
  lb.querySelector("img").src = src;
  lb.hidden = false;
}
$("lightbox").addEventListener("click", () => { $("lightbox").hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("lightbox").hidden = true; });

// ---------- attachments ----------
const MAX_ATTACHMENTS = 10;
const IMAGE_MAX_DIM = 2048;
const IMAGE_KEEP_ORIGINAL_BYTES = 3 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// {id, kind: "image"|"file", name, status: "loading"|"ready"|"error", upload_id?, size?, data_url?, text?, error?}
let attachments = [];

const readAsDataURL = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(new Error("Could not read file"));
  r.readAsDataURL(file);
});
const loadImage = (src) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error("Unsupported image format"));
  img.src = src;
});

// Large images are scaled down / re-encoded as JPEG so requests stay small.
async function imageToDataUrl(file) {
  const original = await readAsDataURL(file);
  const img = await loadImage(original);
  const scale = Math.min(1, IMAGE_MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight));
  const supported = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
  if (scale === 1 && supported && file.size <= IMAGE_KEEP_ORIGINAL_BYTES) return original;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}

// Every attachment: the ORIGINAL file goes to the server, which copies it into the agent's
// sandbox when the message is sent. Documents come back with their text (PDF, DOCX, text…).
async function uploadFile(file) {
  const form = new FormData();
  form.append("file", file, file.name || "pasted-image.png");
  const res = await fetch(`${API_BASE}/api/uploads`, { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `Error ${res.status}`);
  return data; // {id, name, size, text}
}

function renderAttachments() {
  const row = $("attachRow");
  row.hidden = attachments.length === 0;
  row.replaceChildren(...attachments.map((a) => {
    const item = document.createElement("div");
    item.className = `attach-item ${a.kind} ${a.status}`;
    item.title = a.error || a.name;
    if (a.kind === "image" && a.data_url) {
      const img = document.createElement("img");
      img.src = a.data_url;
      img.alt = a.name;
      item.appendChild(img);
    } else {
      const icon = document.createElement("span");
      icon.className = "attach-icon";
      icon.textContent = a.kind === "image" ? "🖼" : "📄";
      const info = document.createElement("span");
      info.className = "attach-info";
      const name = document.createElement("span");
      name.className = "attach-name";
      name.textContent = a.name;
      const sub = document.createElement("span");
      sub.className = "attach-sub";
      sub.textContent = a.status === "loading" ? "Uploading…" : a.status === "error" ? a.error
        : a.text ? `${a.text.length.toLocaleString()} chars · ${fmtSize(a.size || 0)}` : `${fmtSize(a.size || 0)} · sandbox`;
      info.append(name, sub);
      item.append(icon, info);
    }
    if (a.status === "loading") {
      const sp = document.createElement("span");
      sp.className = "spinner";
      item.appendChild(sp);
    }
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "attach-remove";
    rm.title = "Remove";
    rm.textContent = "×";
    rm.addEventListener("click", () => { attachments = attachments.filter((x) => x.id !== a.id); renderAttachments(); });
    item.appendChild(rm);
    return item;
  }));
}

async function addFiles(fileList) {
  if (!NexusAuth.loggedIn) { NexusAuth.requireLogin("Log in to attach files."); return; }
  for (const file of Array.from(fileList || [])) {
    if (attachments.length >= MAX_ATTACHMENTS) { alert(`You can attach up to ${MAX_ATTACHMENTS} files per message.`); break; }
    const a = { id: newId(), kind: file.type.startsWith("image/") ? "image" : "file", name: file.name || "pasted-image.png", status: "loading" };
    attachments.push(a);
    renderAttachments();
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error("File too large (max 20 MB)");
      const [uploaded, preview] = await Promise.all([
        uploadFile(file),
        a.kind === "image" ? imageToDataUrl(file) : null, // what the model sees (may be scaled down)
      ]);
      Object.assign(a, { upload_id: uploaded.id, name: uploaded.name, size: uploaded.size, text: uploaded.text });
      if (preview) a.data_url = preview;
      a.status = "ready";
    } catch (err) {
      a.status = "error";
      a.error = err.message;
    }
    renderAttachments();
  }
}

// Old browser-stored chats: images whose data was dropped from storage become a text note.
function apiMessages(messages) {
  return messages.map((m) => (typeof m.content === "string" ? { role: m.role, content: m.content } : {
    role: m.role,
    content: m.content.map((p) => (p.type === "image" && !p.data_url ? { type: "text", text: `[image "${p.name}" is no longer available]` } : p)),
  }));
}

function scrollToBottom() { els.chat.scrollTop = els.chat.scrollHeight; }

function renderHistory() {
  els.history.innerHTML = "";
  chats.forEach((c) => {
    const li = document.createElement("li");
    if (c.id === currentId) li.classList.add("active");
    li.innerHTML = `<span></span><button class="del" title="Delete">×</button>`;
    li.querySelector("span").textContent = c.title;
    li.onclick = () => openChat(c.id);
    li.querySelector(".del").onclick = (e) => { e.stopPropagation(); deleteChat(c.id); };
    els.history.appendChild(li);
  });
}

async function renderChat() {
  closeFilePanel();
  const chat = currentChat();
  const id = currentId;
  els.messages.innerHTML = "";
  els.chatTitle.textContent = chat ? chat.title : "New chat";
  renderHistory();
  if (!chat) { els.welcome.style.display = ""; return; }
  els.welcome.style.display = "none";
  let messages;
  try {
    messages = await loadMessages(id);
  } catch (err) {
    if (currentId === id) els.messages.textContent = `⚠ Could not load this chat: ${err.message}`;
    return;
  }
  if (currentId !== id) return; // user opened another chat meanwhile
  els.messages.innerHTML = "";
  messages.forEach((m) => addMessageEl(m.role, m.content, m.files, id));
}

// ---------- chat management ----------
function newChat() {
  currentId = null;
  renderChat();
  els.input.focus();
  els.sidebar.classList.remove("open");
}
function openChat(id) {
  if (busy) return; // wait for the current answer to finish
  currentId = id;
  renderChat();
  els.sidebar.classList.remove("open");
}
async function deleteChat(id) {
  if (busy) return;
  if (!confirm("Delete this conversation?")) return;
  try {
    await api(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (err) { alert(`Could not delete: ${err.message}`); return; }
  chats = chats.filter((c) => c.id !== id);
  loaded.delete(id);
  if (currentId === id) currentId = null;
  renderChat();
}

// ---------- sending ----------
async function send(text) {
  text = text.trim();
  if (busy) return;
  if (attachments.some((a) => a.status === "loading")) { alert("Please wait until the attachments finish loading."); return; }
  const ready = attachments.filter((a) => a.status === "ready");
  if (!text && !ready.length) return;
  if (!NexusAuth.loggedIn) {
    NexusAuth.requireLogin("Log in to start chatting.", text);
    return;
  }
  if (!NexusSettings.isConfigured()) {
    openSettings("model", "Add your API key and model to start chatting.");
    return;
  }

  // The server saves both the question and the answer; `history` is only the copy shown on screen.
  let convId = currentId;
  let isNew = false;
  const history = convId ? loaded.get(convId) || [] : [];
  const content = ready.length
    ? [
      ...(text ? [{ type: "text", text }] : []),
      ...ready.map((a) => (a.kind === "image"
        ? { type: "image", name: a.name, data_url: a.data_url, upload_id: a.upload_id }
        : { type: "file", name: a.name, text: a.text || null, upload_id: a.upload_id })),
    ]
    : text;
  els.welcome.style.display = "none";
  addMessageEl("user", content);

  const sentAttachments = attachments;
  attachments = [];
  renderAttachments();
  els.input.value = "";
  autoResize();
  setBusy(true);

  const { bubble, tools, filesBox } = addMessageEl("assistant", "");
  let files = [];
  bubble.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
  let reply = "";

  try {
    const res = await fetch(`${API_BASE}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings: NexusSettings.get(), conversation_id: convId, content }),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => `${(d.loc || []).slice(1).join(".")}: ${d.msg}`).join("; ") : data.detail;
      throw new Error(detail || `Server error (${res.status})`);
    }

    // Server-Sent Events: data: {"type": "conversation", id, title, new} | {"type": "delta", "text"} | {"type": "error", "message"}
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop();
      for (const evt of events) {
        const line = evt.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const data = JSON.parse(line.slice(6));
        if (data.type === "conversation") {
          convId = data.id;
          running.convId = data.id;
          isNew = data.new;
          if (data.new) {
            chats.unshift({ id: data.id, title: data.title });
            loaded.set(data.id, history);
            if (currentId === null) currentId = data.id;
          }
          els.chatTitle.textContent = data.title;
          renderHistory();
        } else if (data.type === "files") {
          files = data.files;
          renderFiles(filesBox, files, convId);
          scrollToBottom();
        } else if (data.type === "tool") {
          // The deep agent used a tool (write_todos, read_file, task...).
          const chip = document.createElement("span");
          chip.className = "tool-chip";
          chip.textContent = `⚙ ${data.name}`;
          tools.appendChild(chip);
          scrollToBottom();
        } else if (data.type === "delta") {
          reply += data.text;
          bubble.innerHTML = renderMarkdown(reply);
          scrollToBottom();
        } else if (data.type === "stopped") { // Stop button: the server kept what was written so far
          reply += (reply ? "\n\n" : "") + data.text;
          bubble.innerHTML = renderMarkdown(reply);
          bubble.classList.add("stopped");
          scrollToBottom();
        } else if (data.type === "error") {
          throw new Error(data.message);
        }
      }
    }
    if (!reply) throw new Error("(empty response)");
    finishTurn(convId, history, content, reply, files);
  } catch (err) {
    bubble.classList.add("error");
    bubble.textContent = (reply ? reply + "\n\n" : "") + "⚠ " + err.message;
    if (reply) {
      finishTurn(convId, history, content, reply, files); // the server kept the partial answer
    } else {
      // The server dropped the unanswered turn (and a new, empty conversation): give the draft back.
      if (isNew) {
        chats = chats.filter((c) => c.id !== convId);
        loaded.delete(convId);
        if (currentId === convId) currentId = null;
        renderHistory();
      }
      if (!els.input.value) { els.input.value = text; autoResize(); }
      if (!attachments.length) { attachments = sentAttachments.filter((a) => a.status === "ready"); renderAttachments(); }
    }
  } finally {
    setBusy(false);
    els.input.focus();
  }
}

// Mirror what the server saved, and move the conversation to the top of the sidebar.
function finishTurn(convId, history, content, reply, files = []) {
  history.push({ role: "user", content }, { role: "assistant", content: reply, files });
  const i = chats.findIndex((c) => c.id === convId);
  if (i > 0) chats.unshift(...chats.splice(i, 1));
  renderHistory();
}

// While the agent answers, the send button is a Stop button (Esc too).
const running = { convId: null, stopping: false };
function setBusy(v) {
  busy = v;
  running.stopping = false;
  if (!v) running.convId = null;
  els.sendBtn.disabled = false;
  els.sendBtn.classList.toggle("stop", v);
  els.sendBtn.type = v ? "button" : "submit";
  els.sendBtn.setAttribute("aria-label", v ? "Stop" : "Send");
  els.sendBtn.title = v ? "Stop (Esc)" : "Send";
}
async function stopReply() {
  if (!busy || running.stopping || !running.convId) return;
  running.stopping = true;
  els.sendBtn.disabled = true; // until the server confirms (the stream then ends)
  try {
    const res = await fetch(`${API_BASE}/api/conversations/${encodeURIComponent(running.convId)}/stop`, { method: "POST" });
    if (!res.ok) throw new Error(`Error ${res.status}`);
  } catch {
    running.stopping = false;
    els.sendBtn.disabled = false;
  }
}
els.sendBtn.addEventListener("click", (e) => {
  if (!busy) return; // a normal submit
  e.preventDefault();
  stopReply();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !busy || slash.open || !$("lightbox").hidden || !$("filePanel").hidden) return;
  if (document.querySelector("dialog[open], .modal.open")) return; // a dialog uses Esc itself
  e.preventDefault();
  stopReply();
});

function autoResize() {
  els.input.style.height = "auto";
  els.input.style.height = Math.min(els.input.scrollHeight, 200) + "px";
}

// ---------- "/" command menu ----------
// Commands come from the server (agent.py SLASH_COMMANDS). Shown while the box holds only "/name".
let commands = [];
fetch(`${API_BASE}/api/commands`).then((r) => r.json()).then((d) => { commands = d.commands || []; }).catch(() => {});
const slash = { items: [], index: 0, open: false };

function updateSlashMenu() {
  const match = /^\/(\S*)$/.exec(els.input.value); // typing the command name (no space yet)
  if (!match || composing) return closeSlashMenu();
  const typed = match[1].toLowerCase();
  slash.items = commands.filter((c) => c.name.slice(1).toLowerCase().startsWith(typed));
  slash.index = Math.min(slash.index, Math.max(0, slash.items.length - 1));
  renderSlashMenu();
}
// A small monochrome mark per command (the server sends only name, usage and description).
function slashIcon(name) {
  if (name === "/generate_image") return "✦";
  if (name.startsWith("/ppt")) return "▭";
  if (name === "/pdf") return "¶";
  if (name === "/browse") return "◎";
  return "/";
}
function renderSlashMenu() {
  const menu = $("slashMenu");
  const title = Object.assign(document.createElement("div"), { className: "slash-title", textContent: "Commands" });
  const rows = slash.items.map((c, i) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `slash-item${i === slash.index ? " active" : ""}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", i === slash.index);
    row.innerHTML = '<span class="slash-icon" aria-hidden="true"></span><span class="slash-text">'
      + '<span class="slash-line"><span class="slash-name"></span><span class="slash-args"></span></span>'
      + '<span class="slash-desc"></span></span><span class="slash-enter" aria-hidden="true">↵</span>';
    row.querySelector(".slash-icon").textContent = slashIcon(c.name);
    row.querySelector(".slash-name").textContent = c.name;
    row.querySelector(".slash-args").textContent = c.usage.slice(c.name.length).trim();
    row.querySelector(".slash-desc").textContent = c.description;
    row.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the text box
    row.addEventListener("click", () => pickSlashCommand(i));
    return row;
  });
  if (!rows.length) rows.push(Object.assign(document.createElement("div"), { className: "slash-empty", textContent: "No matching command" }));
  const foot = document.createElement("div");
  foot.className = "slash-foot";
  foot.innerHTML = "<span><kbd>↑</kbd><kbd>↓</kbd>navigate</span><span><kbd>↵</kbd>select</span><span><kbd>esc</kbd>close</span>";
  menu.replaceChildren(title, ...rows, foot);
  menu.hidden = false;
  slash.open = true;
  menu.querySelector(".slash-item.active")?.scrollIntoView({ block: "nearest" });
}
function closeSlashMenu() {
  $("slashMenu").hidden = true;
  slash.open = false;
  slash.index = 0;
}
function pickSlashCommand(i) {
  const cmd = slash.items[i];
  if (!cmd) return;
  els.input.value = `${cmd.name} `;
  closeSlashMenu();
  autoResize();
  els.input.focus();
  els.input.setSelectionRange(els.input.value.length, els.input.value.length);
}
// Returns true when the key was used by the menu (so Enter doesn't also send).
function handleSlashKey(e) {
  if (!slash.open || e.isComposing || composing) return false;
  const n = slash.items.length;
  if (e.key === "ArrowDown" && n) slash.index = (slash.index + 1) % n;
  else if (e.key === "ArrowUp" && n) slash.index = (slash.index - 1 + n) % n;
  else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && n) { e.preventDefault(); pickSlashCommand(slash.index); return true; }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSlashMenu(); return true; }
  else return false;
  e.preventDefault();
  renderSlashMenu();
  return true;
}

// ---------- events ----------
els.composer.addEventListener("submit", (e) => { e.preventDefault(); send(els.input.value); });
els.input.addEventListener("input", () => { autoResize(); updateSlashMenu(); });
els.input.addEventListener("blur", closeSlashMenu);
// Enter = send, Shift+Enter = new line.
// With an IME (e.g. Vietnamese ibus-bamboo / Unikey) the Enter that commits the composed word
// arrives while composing; remember it and send once the composition is committed.
let composing = false;
let pendingSend = false;
const flushPendingSend = () => {
  if (!pendingSend || composing) return;
  pendingSend = false;
  setTimeout(() => send(els.input.value), 0);
};
els.input.addEventListener("compositionstart", () => { composing = true; });
els.input.addEventListener("compositionend", () => { composing = false; updateSlashMenu(); flushPendingSend(); });
els.input.addEventListener("keydown", (e) => {
  if (handleSlashKey(e)) return;
  if (e.key !== "Enter" && e.keyCode !== 229) return;
  if (e.shiftKey) return;
  if (e.isComposing || composing || e.keyCode === 229) {
    if (e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter") pendingSend = true;
    return;
  }
  e.preventDefault();
  send(els.input.value);
});
els.input.addEventListener("keyup", (e) => {
  if ((e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter") && !e.shiftKey) flushPendingSend();
});
$("attachBtn").addEventListener("click", () => $("attachInput").click());
$("attachInput").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
els.input.addEventListener("paste", (e) => {
  const files = Array.from(e.clipboardData?.files || []);
  if (files.length) { e.preventDefault(); addFiles(files); }
});
// Drag & drop files anywhere on the chat area
const dropTarget = document.querySelector(".main");
let dragDepth = 0;
dropTarget.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault(); dragDepth++; $("composerBox").classList.add("drag");
});
dropTarget.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
dropTarget.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("composerBox").classList.remove("drag"); } });
dropTarget.addEventListener("drop", (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault(); dragDepth = 0; $("composerBox").classList.remove("drag");
  addFiles(e.dataTransfer.files);
});
els.newChat.addEventListener("click", newChat);
// ---------- resizable panels (sidebar on the left, file viewer on the right) ----------
const isPhone = () => window.matchMedia("(max-width: 820px)").matches;
const clamp = (v, lo, hi) => Math.round(Math.min(hi, Math.max(lo, v)));
const loadPref = (key, fallback) => { try { return { ...fallback, ...JSON.parse(localStorage.getItem(key)) }; } catch { return fallback; } };
const savePref = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ } };

// Drag `handle` to resize a panel. `widthAt(clientX)` turns the pointer position into a width.
// Listeners sit on window, so the drag keeps working wherever the pointer goes (even if the panel hides).
// Keyboard: ← / → change the width by 10px (Shift: 40px); double-click resets.
function makeResizable(handle, { widthAt, onDrag, onDone, nudge, reset }) {
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || isPhone()) return;
    e.preventDefault();
    document.body.classList.add("resizing");
    handle.classList.add("dragging");
    const move = (ev) => onDrag(widthAt(ev.clientX));
    const up = () => {
      document.body.classList.remove("resizing");
      handle.classList.remove("dragging");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      onDone();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
  handle.addEventListener("dblclick", reset);
  handle.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    nudge((e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 40 : 10));
  });
}

// Sidebar: drag its right edge. Too narrow -> it hides (drag back out to show it again).
const SIDEBAR = { DEFAULT: 270, MIN: 200, MAX: 420, COLLAPSE_AT: 140, KEY: "nexus_ai_sidebar" };
const sidebarPref = loadPref(SIDEBAR.KEY, { width: SIDEBAR.DEFAULT, collapsed: false });

function applySidebar() {
  sidebarPref.width = clamp(sidebarPref.width, SIDEBAR.MIN, SIDEBAR.MAX);
  document.documentElement.style.setProperty("--sidebar-width", `${sidebarPref.width}px`);
  document.body.classList.toggle("sidebar-collapsed", sidebarPref.collapsed);
  $("sidebarResizer").setAttribute("aria-valuenow", sidebarPref.width);
  applyFilePanel(); // the chat column's space changed
}
function setSidebarCollapsed(collapsed) {
  if (isPhone()) { els.sidebar.classList.toggle("open", !collapsed); return; } // phone: slide-over menu
  sidebarPref.collapsed = collapsed;
  applySidebar();
  savePref(SIDEBAR.KEY, sidebarPref);
}
$("sidebarHide").addEventListener("click", () => setSidebarCollapsed(true));
els.menuBtn.addEventListener("click", () => (isPhone() ? els.sidebar.classList.toggle("open") : setSidebarCollapsed(false)));
makeResizable($("sidebarResizer"), {
  widthAt: (x) => x - els.sidebar.getBoundingClientRect().left,
  onDrag: (w) => {
    sidebarPref.collapsed = w < SIDEBAR.COLLAPSE_AT;
    if (!sidebarPref.collapsed) sidebarPref.width = w;
    applySidebar();
  },
  onDone: () => savePref(SIDEBAR.KEY, sidebarPref),
  nudge: (dx) => { sidebarPref.width += dx; applySidebar(); savePref(SIDEBAR.KEY, sidebarPref); },
  reset: () => { sidebarPref.width = SIDEBAR.DEFAULT; applySidebar(); savePref(SIDEBAR.KEY, sidebarPref); },
});

// File viewer: a column next to the chat; drag its left edge. The chat column always keeps CHAT_MIN px.
const FILE_PANEL = { DEFAULT: 520, MIN: 320, MAX: 900, CHAT_MIN: 420, KEY: "nexus_ai_file_panel" };
const filePanelPref = loadPref(FILE_PANEL.KEY, { width: FILE_PANEL.DEFAULT });

function filePanelMax() {
  const sidebar = !isPhone() && !sidebarPref.collapsed ? els.sidebar.offsetWidth : 0;
  return Math.max(FILE_PANEL.MIN, Math.min(FILE_PANEL.MAX, window.innerWidth - sidebar - FILE_PANEL.CHAT_MIN));
}
function applyFilePanel() {
  const max = filePanelMax();
  const width = clamp(filePanelPref.width, FILE_PANEL.MIN, max);
  document.documentElement.style.setProperty("--file-panel-width", `${width}px`);
  const handle = $("filePanelResizer");
  handle.setAttribute("aria-valuenow", width);
  handle.setAttribute("aria-valuemax", max);
}
makeResizable($("filePanelResizer"), {
  widthAt: (x) => window.innerWidth - x,
  onDrag: (w) => { filePanelPref.width = clamp(w, FILE_PANEL.MIN, filePanelMax()); applyFilePanel(); },
  onDone: () => savePref(FILE_PANEL.KEY, filePanelPref),
  nudge: (dx) => { // left edge: ← makes the panel wider
    filePanelPref.width = clamp(filePanelPref.width - dx, FILE_PANEL.MIN, filePanelMax());
    applyFilePanel();
    savePref(FILE_PANEL.KEY, filePanelPref);
  },
  reset: () => { filePanelPref.width = FILE_PANEL.DEFAULT; applyFilePanel(); savePref(FILE_PANEL.KEY, filePanelPref); },
});

$("sidebarResizer").setAttribute("aria-valuemin", SIDEBAR.MIN);
$("sidebarResizer").setAttribute("aria-valuemax", SIDEBAR.MAX);
$("filePanelResizer").setAttribute("aria-valuemin", FILE_PANEL.MIN);
window.addEventListener("resize", applyFilePanel); // keep the limits right when the window size changes
applySidebar();
$("themeBtn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("nexus_ai_theme", next); } catch { /* ignore */ }
});
document.querySelectorAll(".suggestion").forEach((b) => b.addEventListener("click", () => send(b.textContent)));

renderModelInfo();
renderChat();
if (NexusAuth.loggedIn) importLegacyChats().then(loadChatList);
// Message typed before logging in -> back in the box so the user can just press Enter.
const loginDraft = NexusAuth.takeDraft();
if (loginDraft) { els.input.value = loginDraft; autoResize(); }
if (!NexusAuth.loggedIn) els.input.focus();
else if (!NexusSettings.isConfigured()) openSettings("model", loginDraft ? "Add your API key and model, then send your message." : "");
else els.input.focus();
