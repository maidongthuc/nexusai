// NEXUS AI - Settings > Files: the user's own files for every conversation (templates, logos, fonts),
// kept on the server and mounted in each new sandbox (/workspace/assets, installed fonts).
(function () {
  const $ = (id) => document.getElementById(id);
  const enc = encodeURIComponent;
  const status = (text, kind = "info") => window.NexusSettings.setStatus(text, kind);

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
  const date = (t) => new Date(t * 1000).toLocaleString();

  function item(title, sub, onDelete) {
    const el = document.createElement("div");
    el.className = "item compact";
    el.innerHTML = `
      <div class="item-main">
        <div class="item-title"><span class="mono"></span></div>
        <div class="item-sub"></div>
      </div>
      <button type="button" class="ghost-btn small danger">Delete</button>`;
    el.querySelector(".mono").textContent = title;
    const s = el.querySelector(".item-sub");
    s.textContent = sub;
    s.title = sub;
    el.querySelector("button").addEventListener("click", onDelete);
    return el;
  }

  function fill(list, items, empty) {
    if (!items.length) {
      list.innerHTML = '<div class="empty"></div>';
      list.firstChild.textContent = empty;
    } else list.replaceChildren(...items);
  }

  async function load() {
    try {
      const data = await call("/api/files");
      $("filesBadge").textContent = data.assets.length + data.fonts.length || "";
      $("assetsCount").textContent = data.assets.length ? `(${data.assets.length})` : "";
      $("fontsCount").textContent = data.fonts.length ? `(${data.fonts.length})` : "";
      fill($("assetsList"), data.assets.map((f) => item(f.name, `${size(f.size)} · ${date(f.updated_at)}`,
        () => remove(`/api/files/assets/${enc(f.name)}`, f.name))), "No files yet. Upload a template, a logo…");
      fill($("fontsList"), data.fonts.map((f) => item(f.name, size(f.size),
        () => remove(`/api/files/fonts/${enc(f.name)}`, f.name))), "No fonts. Add the .ttf / .otf files your templates use.");
    } catch (err) { status(err.message, "err"); }
  }

  async function remove(url, what) {
    if (!confirm(`Delete ${what}? New conversations will not have it.`)) return;
    try {
      await call(url, { method: "DELETE" });
      status("Deleted.", "ok");
      load();
    } catch (err) { status(err.message, "err"); }
  }

  async function upload(kind, files) {
    let ok = 0;
    for (const file of files) {
      status(`Uploading ${file.name}…`);
      const body = new FormData();
      body.append("file", file);
      try {
        await call(`/api/files/${kind}`, { method: "POST", body });
        ok += 1;
      } catch (err) { status(`${file.name}: ${err.message}`, "err"); }
    }
    if (ok) status(`✓ ${ok} file(s) saved. They are available in new conversations.`, "ok");
    load();
  }

  for (const [input, kind, list] of [["assetsInput", "assets", "assetsList"], ["fontsInput", "fonts", "fontsList"]]) {
    $(input).addEventListener("change", (e) => { upload(kind, [...e.target.files]); e.target.value = ""; });
    const box = $(list); // drag and drop onto the list
    box.addEventListener("dragover", (e) => { e.preventDefault(); box.classList.add("drop-hover"); });
    box.addEventListener("dragleave", () => box.classList.remove("drop-hover"));
    box.addEventListener("drop", (e) => { e.preventDefault(); box.classList.remove("drop-hover"); upload(kind, [...e.dataTransfer.files]); });
  }
  document.addEventListener("nexus:settings-tab", (e) => {
    if (e.detail === "files" && window.NexusAuth?.loggedIn) load();
  });
})();
