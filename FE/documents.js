// NEXUS AI - Settings > Documents: the user's document library. Files are indexed on the server
// (text -> chunks -> embeddings, rag.py) and the agent searches them in every conversation.
(function () {
  const $ = (id) => document.getElementById(id);
  const status = (text, kind = "info") => window.NexusSettings.setStatus(text, kind);
  let poll = null;

  async function call(path, options = {}) {
    const res = await fetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join("; ") : data.detail;
      throw new Error(detail || `Error ${res.status}`);
    }
    return data;
  }
  const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const date = (t) => new Date(t * 1000).toLocaleDateString();
  const STATUS = { queued: ["Queued", "warn"], indexing: ["Indexing…", "warn"], ready: ["Ready", "ok"], error: ["Error", "err"] };

  function item(d) {
    const el = document.createElement("div");
    el.className = "item compact";
    el.innerHTML = `
      <div class="item-main">
        <div class="item-title"><span class="mono"></span><span class="tag"></span></div>
        <div class="item-sub"></div>
      </div>
      <div class="item-actions"></div>`;
    el.querySelector(".mono").textContent = d.name;
    const [label, kind] = STATUS[d.status] || [d.status, ""];
    const tag = el.querySelector(".tag");
    tag.textContent = label;
    tag.classList.add(kind);
    const parts = [size(d.size)];
    if (d.status === "ready") {
      if (d.pages) parts.push(`${d.pages} ${/\.pptx$/i.test(d.name) ? "slides" : /\.xls/i.test(d.name) ? "sheets" : "pages"}`);
      parts.push(`${d.chunks} passages`);
    }
    parts.push(date(d.created_at));
    const sub = el.querySelector(".item-sub");
    sub.textContent = d.status === "error" ? d.error || "Failed" : parts.join(" · ");
    sub.title = sub.textContent;
    if (d.status === "error") sub.classList.add("err-text");
    const actions = el.querySelector(".item-actions");
    if (d.status === "error" || d.status === "ready") {
      const again = document.createElement("button");
      again.type = "button";
      again.className = "ghost-btn small";
      again.textContent = "Re-index";
      again.addEventListener("click", () => reindex(d));
      actions.append(again);
    }
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ghost-btn small danger";
    del.textContent = "Delete";
    del.addEventListener("click", () => remove(d));
    actions.append(del);
    return el;
  }

  async function load() {
    try {
      const data = await call("/api/documents");
      const docs = data.documents;
      const ready = docs.filter((d) => d.status === "ready").length;
      $("docsBadge").textContent = docs.length || "";
      $("docsCount").textContent = docs.length ? `(${ready}/${docs.length} ready)` : "";
      const list = $("docsList");
      if (!docs.length) {
        list.innerHTML = '<div class="empty">No documents yet. Upload or drop PDF, Word, PowerPoint, Excel or text files.</div>';
      } else list.replaceChildren(...docs.map(item));
      clearTimeout(poll);
      if (docs.some((d) => d.status === "queued" || d.status === "indexing")) poll = setTimeout(load, 2000);
    } catch (err) { status(err.message, "err"); }
  }

  async function engine() {
    const box = $("docsEngine");
    box.textContent = "Checking the embedding model…";
    box.className = "docs-engine";
    try {
      const s = await call("/api/documents/status");
      box.textContent = s.ok
        ? `Embedding model: ${s.model} (${s.dim} dimensions) at ${s.base_url}`
        : `Embedding model ${s.model} at ${s.base_url} is not reachable: ${s.error}`;
      box.classList.add(s.ok ? "ok" : "err");
    } catch (err) { box.textContent = err.message; box.classList.add("err"); }
  }

  async function upload(files) {
    let ok = 0;
    for (const file of files) {
      status(`Uploading ${file.name}…`);
      const body = new FormData();
      body.append("file", file);
      try {
        await call("/api/documents", { method: "POST", body });
        ok += 1;
      } catch (err) { status(`${file.name}: ${err.message}`, "err"); }
    }
    if (ok) status(`✓ ${ok} document(s) uploaded. They are being indexed…`, "ok");
    load();
  }

  async function remove(d) {
    if (!confirm(`Delete ${d.name} from the library? The agent will no longer find it.`)) return;
    try {
      await call(`/api/documents/${d.id}`, { method: "DELETE" });
      status("Deleted.", "ok");
      load();
    } catch (err) { status(err.message, "err"); }
  }

  async function reindex(d) {
    try {
      await call(`/api/documents/${d.id}/reindex`, { method: "POST" });
      load();
    } catch (err) { status(err.message, "err"); }
  }

  async function search(e) {
    e.preventDefault();
    const query = $("docsQuery").value.trim();
    const box = $("docsResults");
    if (!query) return;
    box.innerHTML = '<div class="empty">Searching…</div>';
    try {
      const { results } = await call("/api/documents/search", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, k: 5 }),
      });
      if (!results.length) { box.innerHTML = '<div class="empty">Nothing found.</div>'; return; }
      box.replaceChildren(...results.map((r) => {
        const el = document.createElement("div");
        el.className = "docs-hit";
        el.innerHTML = '<div class="docs-hit-head"></div><div class="docs-hit-text"></div>';
        el.firstChild.textContent = r.name + (r.page ? ` · page ${r.page}` : "") + ` · passage ${r.ord}`;
        el.lastChild.textContent = r.text.length > 600 ? r.text.slice(0, 600) + "…" : r.text;
        return el;
      }));
    } catch (err) { box.innerHTML = ""; status(err.message, "err"); }
  }

  $("docsInput").addEventListener("change", (e) => { upload([...e.target.files]); e.target.value = ""; });
  const box = $("docsList"); // drag and drop onto the list
  box.addEventListener("dragover", (e) => { e.preventDefault(); box.classList.add("drop-hover"); });
  box.addEventListener("dragleave", () => box.classList.remove("drop-hover"));
  box.addEventListener("drop", (e) => { e.preventDefault(); box.classList.remove("drop-hover"); upload([...e.dataTransfer.files]); });
  $("docsSearch").addEventListener("submit", search);
  document.addEventListener("nexus:settings-tab", (e) => {
    if (e.detail === "documents" && window.NexusAuth?.loggedIn) { load(); engine(); }
    else clearTimeout(poll);
  });
})();
