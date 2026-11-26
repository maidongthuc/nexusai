// NEXUS AI - Settings > Skills: the user's skills (/skills/<name>/SKILL.md), saved on the server
// per user for every conversation. The agent lists them by name + description and reads the
// instructions when a request matches.
(function () {
  const $ = (id) => document.getElementById(id);
  const TEMPLATE = `# Title

## When to use
- The user asks for …

## Steps
1. …
2. …

## Output format
- …
`;

  let editing = null; // name of the saved skill being edited, or null for a new one

  const status = (text, kind = "info") => window.NexusSettings.setStatus(text, kind);

  async function call(path, options = {}) {
    const res = await fetch(path, { ...options, headers: options.body ? { "Content-Type": "application/json" } : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join("; ") : data.detail;
      throw new Error(detail || `Error ${res.status}`);
    }
    return data;
  }
  const skillUrl = (name) => `/api/skills/${encodeURIComponent(name)}`;

  // ---------- list ----------
  function showList() {
    $("skillEditor").hidden = true;
    $("skillsListView").hidden = false;
    editing = null;
  }

  async function loadList() {
    const list = $("skillsList");
    try {
      const { skills } = await call("/api/skills");
      $("skillsBadge").textContent = skills.length || "";
      if (!skills.length) {
        list.innerHTML = '<div class="empty">No skills yet. Click "+ New skill", or ask the agent to create one.</div>';
        return;
      }
      list.replaceChildren(...skills.map(renderItem));
    } catch (err) {
      list.innerHTML = '<div class="empty"></div>';
      list.firstChild.textContent = `⚠ ${err.message}`;
    }
  }

  function renderItem(s) {
    const item = document.createElement("div");
    item.className = "item";
    item.innerHTML = `
      <div class="item-main">
        <div class="item-title"><span class="mono"></span><span class="tag" hidden></span></div>
        <div class="item-sub"></div>
      </div>
      <button type="button" class="ghost-btn small">Edit</button>
      <button type="button" class="ghost-btn small danger">Delete</button>`;
    item.querySelector(".mono").textContent = s.name;
    if (s.files) {
      const tag = item.querySelector(".tag");
      tag.hidden = false;
      tag.textContent = `+${s.files} file${s.files > 1 ? "s" : ""}`;
    }
    const sub = item.querySelector(".item-sub");
    sub.textContent = s.error ? `⚠ ${s.error}` : s.description;
    sub.title = sub.textContent;
    if (s.error) sub.style.color = "#f87171";
    const [edit, del] = item.querySelectorAll("button");
    edit.addEventListener("click", () => openEditor(s));
    del.addEventListener("click", async () => {
      if (!confirm(`Delete the skill "${s.name}"${s.files ? ` and its ${s.files} supporting files` : ""}?`)) return;
      try {
        await call(skillUrl(s.name), { method: "DELETE" });
        status(`Deleted ${s.name}.`, "ok");
        loadList();
      } catch (err) { status(err.message, "err"); }
    });
    return item;
  }

  // ---------- editor ----------
  function openEditor(s = null) {
    editing = s?.name || null;
    status(s?.error ? `⚠ ${s.error} — saving fixes it.` : "", s?.error ? "err" : "info");
    $("skName").value = s?.name || "";
    $("skDesc").value = s?.description || "";
    $("skBody").value = s ? s.body : TEMPLATE;
    $("skFiles").textContent = s?.files ? `This skill also has ${s.files} supporting file(s); they are kept when you save.` : "";
    setPreview(false);
    $("skillsListView").hidden = true;
    $("skillEditor").hidden = false;
    (s ? $("skDesc") : $("skName")).focus();
  }

  function setPreview(on) {
    $("skPreview").hidden = !on;
    $("skBody").hidden = on;
    $("skPreviewBtn").textContent = on ? "Edit" : "Preview";
    if (on) {
      const md = $("skBody").value;
      // renderMarkdown (app.js) sanitizes with DOMPurify; plain text if it is not loaded
      if (typeof renderMarkdown === "function") $("skPreview").innerHTML = renderMarkdown(md);
      else $("skPreview").textContent = md;
    }
  }

  async function save() {
    const name = $("skName").value.trim();
    if (!name) return status("Name is required.", "err");
    if (name !== editing) {
      const exists = await call(skillUrl(name)).then(() => true, () => false);
      if (exists) return status(`A skill named "${name}" already exists.`, "err");
    }
    try {
      await call(skillUrl(name), { method: "PUT", body: JSON.stringify({ description: $("skDesc").value, body: $("skBody").value }) });
      if (editing && editing !== name) await call(skillUrl(editing), { method: "DELETE" }); // renamed
      status(`Saved ${name}. The agent can use it from your next message.`, "ok");
      showList();
      loadList();
    } catch (err) { status(err.message, "err"); }
  }

  $("skillNew").addEventListener("click", () => openEditor(null));
  $("skBack").addEventListener("click", () => { showList(); status(""); });
  $("skSave").addEventListener("click", save);
  $("skPreviewBtn").addEventListener("click", () => setPreview($("skPreview").hidden));
  document.addEventListener("nexus:settings-tab", (e) => {
    if (e.detail === "skills" && window.NexusAuth?.loggedIn) { showList(); loadList(); }
  });
})();
