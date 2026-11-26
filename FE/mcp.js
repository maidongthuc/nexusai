// NEXUS AI - Settings > MCP: external MCP servers (Model Context Protocol) whose tools the agent
// can use in every chat. Saved on the server per user; headers / env values (tokens, API keys) are
// encrypted there and never come back to the browser (only their names).
(function () {
  const $ = (id) => document.getElementById(id);
  const VIEWS = ["mcpListView", "mcpFormView", "mcpToolsView"];
  const LABELS = { http: "HTTP", sse: "SSE", stdio: "stdio" };

  let servers = [];       // from GET /api/mcp
  let stdioAllowed = false;
  let transport = "http";
  let editing = null;     // name of the server being edited (null = new)
  let current = null;     // server whose tools are shown

  const status = (text, kind = "info") => window.NexusSettings.setStatus(text, kind);
  const setInline = (text, kind = "info") => { const el = $("mcpStatus"); el.textContent = text; el.className = `db-status ${kind}`; };
  const enc = encodeURIComponent;

  async function call(path, options = {}) {
    const res = await fetch(path, { ...options, headers: options.body ? { "Content-Type": "application/json" } : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => `${(d.loc || []).slice(1).join(".")}: ${d.msg}`).join("; ") : data.detail;
      throw new Error(detail || `Error ${res.status}`);
    }
    return data;
  }

  function show(view) {
    VIEWS.forEach((v) => { $(v).hidden = v !== view; });
    $("settingsModal").querySelector(".settings-body").scrollTop = 0;
  }

  // ======================================================== list
  async function fetchList() {
    const data = await call("/api/mcp");
    servers = data.servers;
    stdioAllowed = data.stdio;
    $("mcpBadge").textContent = servers.length || "";
  }

  async function loadList() {
    show("mcpListView");
    current = null;
    const list = $("mcpList");
    try {
      await fetchList();
      renderList();
    } catch (err) {
      list.innerHTML = '<div class="empty"></div>';
      list.firstChild.textContent = `⚠ ${err.message}`;
    }
  }

  function renderList() {
    const list = $("mcpList");
    if (!servers.length) {
      list.innerHTML = '<div class="empty">No MCP servers yet. Click "+ Add server".</div>';
      return;
    }
    list.replaceChildren(...servers.map(renderServer));
  }

  function where(s) {
    return s.transport === "stdio" ? [s.command, ...s.args].join(" ") : s.url;
  }

  function renderServer(s) {
    const item = document.createElement("div");
    item.className = "item";
    item.innerHTML = `
      <label class="switch" title="Use this server in chats"><input type="checkbox" /><span></span></label>
      <div class="item-main">
        <div class="item-title"><span class="mono"></span><span class="tag"></span></div>
        <div class="item-sub"></div>
      </div>
      <button type="button" class="ghost-btn small primary-ish">Tools</button>
      <button type="button" class="ghost-btn small">Edit</button>
      <button type="button" class="ghost-btn small danger">Delete</button>`;
    item.querySelector(".mono").textContent = s.name;
    item.querySelector(".tag").textContent = LABELS[s.transport];
    const on = s.tools.filter((t) => t.enabled).length;
    const sub = item.querySelector(".item-sub");
    sub.textContent = `${on}/${s.tools.length} tools · ${s.server?.name || ""} · ${where(s)}`;
    if (s.transport === "stdio" && !stdioAllowed) sub.textContent = "⚠ stdio is turned off (NEXUS_MCP_STDIO=1) · " + sub.textContent;
    sub.title = sub.textContent;

    const sw = item.querySelector(".switch input");
    sw.checked = s.enabled;
    sw.addEventListener("change", async () => {
      try {
        await call(`/api/mcp/${enc(s.name)}`, { method: "PATCH", body: JSON.stringify({ enabled: sw.checked }) });
        s.enabled = sw.checked;
        status(`${s.name} ${sw.checked ? "enabled" : "disabled"} — from your next message.`, "ok");
      } catch (err) { sw.checked = !sw.checked; status(err.message, "err"); }
    });
    const [tools, edit, del] = item.querySelectorAll("button");
    tools.addEventListener("click", () => openTools(s.name));
    edit.addEventListener("click", () => openForm(s));
    del.addEventListener("click", async () => {
      if (!confirm(`Delete the MCP server "${s.name}"? The agent stops using its ${s.tools.length} tools.`)) return;
      try {
        await call(`/api/mcp/${enc(s.name)}`, { method: "DELETE" });
        status(`Deleted ${s.name}.`, "ok");
        loadList();
      } catch (err) { status(err.message, "err"); }
    });
    return item;
  }

  // ======================================================== form
  function setTransport(t) {
    transport = t;
    $("mcpTransport").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.t === t));
    const stdio = t === "stdio";
    $("mcpFormView").querySelectorAll("[data-for]").forEach((el) => { el.hidden = (el.dataset.for === "stdio") !== stdio; });
    $("mcpKvTitle").innerHTML = stdio ? "Environment variables <small>e.g. GITHUB_TOKEN</small>" : "Headers <small>e.g. Authorization: Bearer …</small>";
    $("mcpStdioNote").hidden = !stdio || stdioAllowed;
    // headers and env are different things: start over when switching between them
    const saved = editing && servers.find((x) => x.name === editing);
    const savedNames = saved && (saved.transport === "stdio") === stdio ? (stdio ? saved.env_names : saved.header_names) : [];
    $("mcpKv").replaceChildren();
    savedNames.forEach((n) => addKv(n, true));
    if (!savedNames.length && !stdio) addKv("Authorization", false);
  }

  function addKv(key = "", saved = false) {
    const row = document.createElement("div");
    row.className = "param-row kv-row";
    row.innerHTML = `
      <input class="kv-key" type="text" placeholder="Name" autocomplete="off" spellcheck="false" />
      <div class="pw-wrap"><input class="kv-val" type="password" autocomplete="new-password" spellcheck="false" />
        <button type="button" class="pw-eye" title="Show value" aria-label="Show value"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/></svg></button></div>
      <button type="button" class="ghost-btn small danger" title="Remove">×</button>`;
    row.querySelector(".kv-key").value = key;
    const val = row.querySelector(".kv-val");
    val.placeholder = saved ? "•••••• saved — leave empty to keep" : (key === "Authorization" ? "Bearer …" : "Value");
    const eye = row.querySelector(".pw-eye");
    eye.addEventListener("click", () => { val.type = val.type === "password" ? "text" : "password"; eye.classList.toggle("on", val.type === "text"); });
    row.querySelector(".danger").addEventListener("click", () => row.remove());
    $("mcpKv").appendChild(row);
  }

  function readKv() {
    const out = {};
    $("mcpKv").querySelectorAll(".kv-row").forEach((row) => {
      const key = row.querySelector(".kv-key").value.trim();
      if (key) out[key] = row.querySelector(".kv-val").value; // empty = keep the saved value
    });
    return out;
  }

  function openForm(s = null) {
    editing = s?.name || null;
    $("mcpFormTitle").textContent = s ? `Edit ${s.name}` : "New MCP server";
    $("mcpName").value = s?.name || "";
    $("mcpName").disabled = !!s; // tools are named after it
    $("mcpUrl").value = s?.url || "";
    $("mcpCommand").value = s?.command || "";
    $("mcpArgs").value = (s?.args || []).join("\n");
    $("mcpDesc").value = s?.description || "";
    $("mcpJson").value = "";
    $("mcpJsonStatus").textContent = "";
    $("mcpJsonBox").open = false;
    $("mcpConnect").textContent = s ? "Save & reconnect" : "Connect";
    setInline("");
    status("");
    setTransport(s?.transport || "http");
    show("mcpFormView");
    (s ? $("mcpUrl") : $("mcpName")).focus();
  }

  function readForm() {
    const kv = readKv();
    return {
      name: $("mcpName").value.trim(),
      transport,
      url: $("mcpUrl").value.trim(),
      command: $("mcpCommand").value.trim(),
      args: $("mcpArgs").value.split("\n").map((a) => a.trim()).filter(Boolean),
      headers: transport === "stdio" ? {} : kv,
      env: transport === "stdio" ? kv : {},
      description: $("mcpDesc").value.trim(),
    };
  }

  // ---------- paste a JSON config (Claude Desktop / Cursor / VS Code style) ----------
  function importJson() {
    const out = $("mcpJsonStatus");
    const say = (text, kind) => { out.textContent = text; out.className = `db-status ${kind}`; };
    let data;
    try { data = JSON.parse($("mcpJson").value); } catch (err) { return say(`✗ Not valid JSON: ${err.message}`, "err"); }
    const all = data.mcpServers || data.servers || data;
    let entries = Object.entries(all || {}).filter(([, v]) => v && typeof v === "object" && (v.command || v.url || v.serverUrl));
    if (!entries.length && (data.command || data.url)) entries = [["server", data]];
    if (!entries.length) return say("✗ No server found (expected command or url).", "err");
    const [rawName, cfg] = entries[0];
    const url = cfg.url || cfg.serverUrl || "";
    const type = String(cfg.type || cfg.transport || "").toLowerCase();
    const t = cfg.command ? "stdio" : (type === "sse" || /\/sse\/?$/.test(url) ? "sse" : "http");
    if (!editing) {
      let name = rawName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
      if (!/^[a-z]/.test(name)) name = `mcp_${name}`.slice(0, 40);
      $("mcpName").value = name;
    }
    $("mcpUrl").value = url;
    $("mcpCommand").value = cfg.command || "";
    const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
    $("mcpArgs").value = args.join("\n");
    setTransport(t);
    const kv = (t === "stdio" ? cfg.env : cfg.headers) || {};
    if (Object.keys(kv).length) {
      $("mcpKv").replaceChildren();
      for (const [k, v] of Object.entries(kv)) { addKv(k, false); $("mcpKv").lastElementChild.querySelector(".kv-val").value = String(v); }
    }
    $("mcpJsonBox").open = false;
    say("", "info");
    const more = entries.length > 1 ? ` (${entries.length - 1} more in the JSON: add them one by one)` : "";
    setInline(`Filled from "${rawName}"${more}. Click Test or Connect.`, "info");
  }

  async function withBusy(btn, text, fn) {
    const buttons = [$("mcpConnect"), $("mcpTest")];
    buttons.forEach((b) => { b.disabled = true; });
    setInline(text);
    try { await fn(); } catch (err) { setInline(`✗ ${err.message}`, "err"); } finally { buttons.forEach((b) => { b.disabled = false; }); }
  }

  $("mcpTest").addEventListener("click", () => withBusy($("mcpTest"), "Connecting…", async () => {
    const r = await call("/api/mcp/test", { method: "POST", body: JSON.stringify(readForm()) });
    setInline(`✓ Connected · ${r.server.name || "server"} · ${r.tools.length} tools`, "ok");
  }));

  $("mcpConnect").addEventListener("click", () => withBusy($("mcpConnect"), "Connecting…", async () => {
    const body = readForm();
    const s = editing
      ? await call(`/api/mcp/${enc(editing)}`, { method: "PUT", body: JSON.stringify(body) })
      : await call("/api/mcp", { method: "POST", body: JSON.stringify(body) });
    setInline(`✓ Connected · ${s.tools.length} tools`, "ok");
    await fetchList();
    openTools(s.name);
    status(`✓ ${s.name}: ${s.tools.length} tools. The agent can use them from your next message.`, "ok");
  }));

  // ======================================================== tools of one server
  function openTools(name) {
    current = name;
    renderTools();
    show("mcpToolsView");
  }

  function renderTools() {
    const s = servers.find((x) => x.name === current);
    if (!s) return loadList();
    $("mcptTitle").textContent = s.name;
    $("mcptKind").textContent = LABELS[s.transport];
    $("mcptSub").textContent = [s.server?.name && `${s.server.name} ${s.server.version || ""}`.trim(), where(s)].filter(Boolean).join(" · ");
    const on = s.tools.filter((t) => t.enabled).length;
    $("mcptCount").textContent = `(${on}/${s.tools.length} enabled)`;
    const list = $("mcptList");
    if (!s.tools.length) {
      list.innerHTML = '<div class="empty">This server has no tools.</div>';
      return;
    }
    list.replaceChildren(...s.tools.map((t) => {
      const item = document.createElement("div");
      item.className = "item compact";
      item.innerHTML = `
        <label class="switch" title="Let the agent use this tool"><input type="checkbox" /><span></span></label>
        <div class="item-main"><div class="item-title mono"></div><div class="item-sub"></div></div>`;
      item.querySelector(".item-title").textContent = t.full_name;
      const sub = item.querySelector(".item-sub");
      sub.textContent = t.description || t.title || "";
      sub.title = sub.textContent;
      const sw = item.querySelector("input");
      sw.checked = t.enabled;
      sw.addEventListener("change", () => { t.enabled = sw.checked; saveDisabled(s); });
      return item;
    }));
  }

  async function saveDisabled(s) {
    try {
      const updated = await call(`/api/mcp/${enc(s.name)}/tools`, {
        method: "PUT", body: JSON.stringify({ disabled: s.tools.filter((t) => !t.enabled).map((t) => t.name) }),
      });
      Object.assign(s, updated);
      renderTools();
      status("Saved — from your next message.", "ok");
    } catch (err) { status(err.message, "err"); }
  }

  function setAll(enabled) {
    const s = servers.find((x) => x.name === current);
    if (!s) return;
    s.tools.forEach((t) => { t.enabled = enabled; });
    saveDisabled(s);
  }

  $("mcptRefresh").addEventListener("click", async () => {
    const btn = $("mcptRefresh");
    btn.disabled = true;
    status("Connecting…");
    try {
      const updated = await call(`/api/mcp/${enc(current)}/refresh`, { method: "POST" });
      Object.assign(servers.find((x) => x.name === current), updated);
      renderTools();
      status(`✓ ${updated.tools.length} tools`, "ok");
    } catch (err) { status(err.message, "err"); } finally { btn.disabled = false; }
  });

  $("mcpAdd").addEventListener("click", () => openForm(null));
  $("mcpFormBack").addEventListener("click", () => { loadList(); status(""); });
  $("mcptBack").addEventListener("click", () => { loadList(); status(""); });
  $("mcpAddKv").addEventListener("click", () => addKv());
  $("mcpJsonImport").addEventListener("click", importJson);
  $("mcptAll").addEventListener("click", () => setAll(true));
  $("mcptNone").addEventListener("click", () => setAll(false));
  $("mcpTransport").querySelectorAll("button").forEach((b) => b.addEventListener("click", () => setTransport(b.dataset.t)));
  document.addEventListener("nexus:settings-tab", (e) => {
    if (e.detail === "mcp" && window.NexusAuth?.loggedIn) loadList();
  });
})();
