// NEXUS AI - Settings > Databases: the user's database connections and their read-only SQL tools.
// Connections and tools are saved on the server (per user, for every conversation). Passwords are
// encrypted there and never come back to the browser.
(function () {
  const $ = (id) => document.getElementById(id);
  const VIEWS = ["dbListView", "dbFormView", "dbToolsView", "dbToolEditor"];
  const PARAM_TYPES = ["string", "number", "integer", "boolean"];
  const SQL_TEMPLATE = "SELECT TOP 100 *\nFROM TableName\nWHERE (%(code)s IS NULL OR Code = %(code)s)\nORDER BY 1 DESC";

  let kinds = { mssql: { label: "SQL Server", port: 1433 }, postgres: { label: "PostgreSQL", port: 5432 }, mysql: { label: "MySQL", port: 3306 } };
  let databases = [];   // from GET /api/databases
  let current = null;   // name of the database whose tools are shown
  let editingDb = null; // name of the connection being edited (null = new)
  let kind = "mssql";
  let proposals = [];   // generated, not saved yet
  let editingTool = null; // saved tool being edited (null = new)
  let editingProposal = null; // proposal opened in the editor

  const status = (text, kindName = "info") => window.NexusSettings.setStatus(text, kindName);
  const setInline = (el, text, kindName = "info") => { el.textContent = text; el.className = `db-status ${kindName}`; };

  async function call(path, options = {}) {
    const res = await fetch(path, { ...options, headers: options.body ? { "Content-Type": "application/json" } : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => `${(d.loc || []).slice(1).join(".")}: ${d.msg}`).join("; ") : data.detail;
      throw new Error(detail || `Error ${res.status}`);
    }
    return data;
  }
  const enc = encodeURIComponent;
  const toolLabel = (t) => `${t.name}(${Object.keys(t.parameters?.properties || {}).join(", ")})`;

  function show(view) {
    VIEWS.forEach((v) => { $(v).hidden = v !== view; });
    $("settingsModal").querySelector(".settings-body").scrollTop = 0;
  }

  // ======================================================== list of databases
  async function fetchList() {
    const data = await call("/api/databases");
    kinds = data.kinds || kinds;
    databases = data.databases;
    $("dbBadge").textContent = databases.length || "";
    watchJobs();
  }

  // ---------- background generation: poll while a job runs, toast when it ends ----------
  const jobState = {}; // database name -> last status seen in this page
  let pollTimer = null;

  function jobText(job) {
    if (!job) return "";
    if (job.status === "running") return " · ⏳ generating tools…";
    if (job.status === "done" && job.proposals) return ` · ✨ ${job.proposals} proposed tools to review`;
    if (job.status === "error" && !job.seen) return " · ⚠ generation failed";
    return "";
  }

  function watchJobs() {
    for (const d of databases) {
      const before = jobState[d.name];
      const now = d.job?.status;
      // a job that ended while this page watched it, or ended while the page was closed (not seen yet)
      if ((before === "running" && now && now !== "running") || (!before && now && now !== "running" && !d.job.seen)) {
        notify(d);
      }
      jobState[d.name] = now;
    }
    const running = databases.some((d) => d.job?.status === "running");
    if (running && !pollTimer) pollTimer = setInterval(poll, 4000);
    if (!running && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  async function poll() {
    try {
      await fetchList();
      if (!$("dbListView").hidden && $("settingsModal").open) renderListItems();
      if (current && !$("dbToolsView").hidden && $("settingsModal").open) loadJob();
    } catch { /* offline: try again next time */ }
  }

  function notify(d) {
    if (d.job.error === "Cancelled.") return; // the user cancelled it
    const ok = d.job.status === "done";
    toast(ok ? `✓ Done: ${d.job.proposals} tools generated for ${d.name}` : `⚠ Generating tools for ${d.name} failed`,
      ok ? "ok" : "err", "Review", () => { window.NexusSettings.open("databases"); openDb(d.name); });
  }

  function toast(text, kindName, actionLabel, action) {
    const el = document.createElement("div");
    el.className = `toast ${kindName}`;
    el.innerHTML = '<span class="toast-text"></span><button type="button" class="toast-btn"></button><button type="button" class="toast-close" aria-label="Close">×</button>';
    el.querySelector(".toast-text").textContent = text;
    const btn = el.querySelector(".toast-btn");
    btn.textContent = actionLabel;
    btn.addEventListener("click", () => { el.remove(); action(); });
    el.querySelector(".toast-close").addEventListener("click", () => el.remove());
    let box = document.getElementById("toasts");
    if (!box) { box = Object.assign(document.createElement("div"), { id: "toasts" }); document.body.appendChild(box); }
    box.appendChild(el);
    setTimeout(() => el.remove(), 15000);
  }

  async function loadList() {
    show("dbListView");
    current = null;
    const list = $("dbList");
    try {
      await fetchList();
      renderListItems();
    } catch (err) {
      list.innerHTML = '<div class="empty"></div>';
      list.firstChild.textContent = `⚠ ${err.message}`;
    }
  }

  function renderListItems() {
    const list = $("dbList");
    if (!databases.length) {
      list.innerHTML = '<div class="empty">No databases yet. Click "+ Add database".</div>';
      return;
    }
    list.replaceChildren(...databases.map(renderDb));
  }

  function renderDb(d) {
    const item = document.createElement("div");
    item.className = "item";
    item.innerHTML = `
      <label class="switch" title="Use this database in chats"><input type="checkbox" /><span></span></label>
      <div class="item-main">
        <div class="item-title"><span class="mono"></span><span class="tag"></span></div>
        <div class="item-sub"></div>
      </div>
      <button type="button" class="ghost-btn small primary-ish">Tools</button>
      <button type="button" class="ghost-btn small">Edit</button>
      <button type="button" class="ghost-btn small danger">Delete</button>`;
    item.querySelector(".item-title .mono").textContent = d.name;
    item.querySelector(".tag").textContent = d.label;
    item.querySelector(".item-sub").textContent =
      `${d.host}${d.port ? `:${d.port}` : ""} · ${d.database} · ${d.tables} tables · ${d.tools_enabled}/${d.tools} tools`
      + jobText(d.job);
    const toggle = item.querySelector("input");
    toggle.checked = d.enabled;
    toggle.addEventListener("change", async () => {
      try {
        await call(`/api/databases/${enc(d.name)}`, { method: "PATCH", body: JSON.stringify({ enabled: toggle.checked }) });
        status(`${d.name} ${toggle.checked ? "enabled" : "disabled"} for chats.`, "ok");
      } catch (err) { toggle.checked = !toggle.checked; status(err.message, "err"); }
    });
    const [tools, edit, del] = item.querySelectorAll("button");
    tools.addEventListener("click", () => openDb(d.name));
    edit.addEventListener("click", () => openForm(d));
    del.addEventListener("click", async () => {
      if (!confirm(`Delete the connection "${d.name}" and its ${d.tools} tools?`)) return;
      try {
        await call(`/api/databases/${enc(d.name)}`, { method: "DELETE" });
        status(`Deleted ${d.name}.`, "ok");
        loadList();
      } catch (err) { status(err.message, "err"); }
    });
    return item;
  }

  // ======================================================== connection form
  function setKind(k) {
    kind = k;
    document.querySelectorAll("#dbKind button").forEach((b) => b.classList.toggle("active", b.dataset.kind === k));
    $("dbPort").placeholder = String(kinds[k]?.port || "");
  }

  function openForm(d = null) {
    editingDb = d?.name || null;
    status("");
    $("dbFormTitle").textContent = d ? `Edit ${d.name}` : "New database";
    setKind(d?.kind || "mssql");
    $("dbHost").value = d?.host || "";
    $("dbPort").value = d?.port || "";
    $("dbDatabase").value = d?.database || "";
    $("dbUser").value = d?.username || "";
    $("dbPassword").value = "";
    $("dbPassword").placeholder = d ? "unchanged" : "";
    $("dbPassword").type = "password";
    $("dbEye").classList.remove("on");
    $("dbName").value = d?.name || "";
    $("dbName").disabled = !!d; // tools are saved under the name
    $("dbDesc").value = d?.description || "";
    $("dbTimeout").value = d?.timeout || 30;
    $("dbMore").open = !!d?.description;
    setInline($("dbStatus"), "");
    show("dbFormView");
    $("dbHost").focus();
  }

  function readForm() {
    const port = $("dbPort").value.trim();
    return {
      kind,
      host: $("dbHost").value.trim(),
      port: port ? Number(port) : null,
      database: $("dbDatabase").value.trim(),
      username: $("dbUser").value.trim(),
      password: $("dbPassword").value || null,
      name: editingDb || $("dbName").value.trim() || null,
      description: $("dbDesc").value.trim(),
      timeout: Number($("dbTimeout").value) || 30,
    };
  }

  async function connect(e) {
    const btn = e.currentTarget;
    const body = readForm();
    if (!body.host || !body.database || !body.username) return setInline($("dbStatus"), "Host, database and username are required.", "err");
    if (!editingDb && !body.password) return setInline($("dbStatus"), "Password is required.", "err");
    btn.disabled = true;
    setInline($("dbStatus"), "Connecting…");
    try {
      const saved = editingDb
        ? await call(`/api/databases/${enc(editingDb)}`, { method: "PUT", body: JSON.stringify(body) })
        : await call("/api/databases", { method: "POST", body: JSON.stringify(body) });
      setInline($("dbStatus"), `✓ Connected · ${saved.tables} tables`, "ok");
      $("dbPassword").value = "";
      await fetchList();
      setTimeout(() => openDb(saved.name), 900); // let the user see "Connected"
    } catch (err) {
      setInline($("dbStatus"), err.message, "err");
    } finally { btn.disabled = false; }
  }

  // ======================================================== one database: coverage, generate, tools
  async function openDb(name) {
    current = name;
    proposals = [];
    renderProposals();
    status("");
    setInline($("dbtGenStatus"), "");
    $("dbtHint").value = "";
    if (!databases.find((d) => d.name === name)) await fetchList();
    const d = databases.find((x) => x.name === name);
    if (!d) return loadList();
    $("dbtTitle").textContent = d.name;
    $("dbtKind").textContent = d.label;
    $("dbtSub").textContent = `${d.host}${d.port ? `:${d.port}` : ""} · ${d.database} · ${d.tables} tables`;
    show("dbToolsView");
    await Promise.all([refreshTools(), loadJob()]);
  }

  // The generation of this database: running / done (proposals to review) / failed.
  async function loadJob() {
    const name = current;
    let job;
    try { ({ job } = await call(`/api/databases/${enc(name)}/generate`)); } catch { return; }
    if (name !== current) return;
    const running = job?.status === "running";
    $("dbtGenerate").disabled = running;
    $("dbtGenerate").textContent = running ? "⏳ Generating…" : "✨ Generate tools";
    $("dbtCancel").hidden = !running;
    if (!job) { setInline($("dbtGenStatus"), ""); return; }
    if (running) {
      const mins = Math.max(0, Math.round((Date.now() / 1000 - job.started_at) / 60));
      setInline($("dbtGenStatus"), `Running in the background (${mins} min) — you can close this window, you will be told when it is done.`);
      return;
    }
    if (job.status === "error") {
      setInline($("dbtGenStatus"), job.error || "Generation failed.", "err");
      return;
    }
    const keep = new Set(proposals.filter((p) => !p.selected).map((p) => p.name)); // keep unticked choices
    proposals = job.result.tools.map((t) => ({ ...t, selected: t.test.ok && !keep.has(t.name) }));
    const ok = proposals.filter((t) => t.test.ok).length;
    const cov = job.result.coverage;
    const when = new Date(job.finished_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    setInline($("dbtGenStatus"),
      `Done at ${when}: ${proposals.length} tools to review, ${ok} work · all proposals cover ${cov.covered}/${cov.total} tables` +
      (cov.missing.length ? ` (not covered: ${cov.missing.join(", ")})` : " ✓"),
      cov.missing.length ? "info" : "ok");
    renderProposals();
  }

  async function refreshTools() {
    const [{ tables }, { tools }] = await Promise.all([
      call(`/api/databases/${enc(current)}/tables`),
      call(`/api/dbtools?database=${enc(current)}`),
    ]).catch((err) => { status(err.message, "err"); return [{ tables: [] }, { tools: [] }]; });
    renderCoverage(tables);
    renderSaved(tools);
  }

  function renderCoverage(tables) {
    const box = $("dbtCoverage");
    const covered = tables.filter((t) => t.tools.length).length;
    const pct = tables.length ? Math.round((covered / tables.length) * 100) : 0;
    box.innerHTML = `
      <div><b>${covered} / ${tables.length}</b> tables are read by your saved tools${covered < tables.length ? " — the agent can still query the others with SQL" : " ✓"}</div>
      <div class="coverage-bar"><span style="width:${pct}%"></span></div>
      <details><summary>Show tables</summary><div class="coverage-table"></div></details>`;
    const grid = box.querySelector(".coverage-table");
    tables.forEach((t) => {
      const name = document.createElement("span");
      name.className = "mono";
      name.textContent = `${t.name}${t.type === "view" ? " (view)" : ""}${t.rows != null ? ` · ${t.rows.toLocaleString()}` : ""}`;
      const tools = document.createElement("span");
      tools.textContent = t.tools.length ? t.tools.join(", ") : "not covered";
      if (!t.tools.length) tools.className = "miss";
      grid.append(name, tools);
    });
  }

  function renderSaved(tools) {
    $("dbtCount").textContent = tools.length ? `(${tools.length})` : "";
    const list = $("dbtList");
    if (!tools.length) {
      list.innerHTML = '<div class="empty">No tools yet. Generate them above, or add one with "+ New SQL tool".</div>';
      return;
    }
    list.replaceChildren(...tools.map((t) => {
      const item = document.createElement("div");
      item.className = "item";
      item.innerHTML = `
        <label class="switch" title="Enabled"><input type="checkbox" /><span></span></label>
        <div class="item-main"><div class="item-title mono"></div><div class="item-sub"></div></div>
        <button type="button" class="ghost-btn small">Edit</button>
        <button type="button" class="ghost-btn small danger">Delete</button>`;
      item.querySelector(".item-title").textContent = toolLabel(t);
      const sub = item.querySelector(".item-sub");
      sub.textContent = t.error ? `⚠ ${t.error}` : t.description;
      sub.title = sub.textContent;
      if (t.error) sub.style.color = "#f87171";
      const toggle = item.querySelector("input");
      toggle.checked = t.enabled;
      toggle.disabled = !!t.error;
      toggle.addEventListener("change", async () => {
        try {
          await call(`/api/dbtools/${enc(current)}/${enc(t.name)}`, { method: "PATCH", body: JSON.stringify({ enabled: toggle.checked }) });
          status(`${t.name} ${toggle.checked ? "enabled" : "disabled"}.`, "ok");
        } catch (err) { toggle.checked = !toggle.checked; status(err.message, "err"); }
      });
      const [edit, del] = item.querySelectorAll("button");
      edit.addEventListener("click", () => openToolEditor(t, false));
      del.addEventListener("click", async () => {
        if (!confirm(`Delete the tool "${t.name}"?`)) return;
        try {
          await call(`/api/dbtools/${enc(current)}/${enc(t.name)}`, { method: "DELETE" });
          status(`Deleted ${t.name}.`, "ok");
          refreshTools();
        } catch (err) { status(err.message, "err"); }
      });
      return item;
    }));
  }

  // ---------- generate
  // Starts the generation on the server and returns: it keeps running if this window is closed.
  async function generate(e) {
    if (!window.NexusSettings.isConfigured()) return setInline($("dbtGenStatus"), "Set your model in Settings > Model first.", "err");
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await call(`/api/databases/${enc(current)}/generate`, {
        method: "POST",
        body: JSON.stringify({ model: window.NexusSettings.get().model, hint: $("dbtHint").value.trim() }),
      });
      proposals = [];
      renderProposals();
      await fetchList(); // starts polling
      await loadJob();
    } catch (err) {
      setInline($("dbtGenStatus"), err.message, "err");
      btn.disabled = false;
    }
  }

  async function cancelGenerate() {
    try {
      await call(`/api/databases/${enc(current)}/generate`, { method: "DELETE" });
      await fetchList();
      await loadJob();
    } catch (err) { status(err.message, "err"); }
  }

  function renderProposals() {
    const list = $("dbtProposals");
    list.hidden = $("dbtProposalActions").hidden = !proposals.length;
    list.replaceChildren(...proposals.map((p, i) => {
      const item = document.createElement("div");
      item.className = `item proposal${p.test.ok ? "" : " failed"}`;
      item.innerHTML = `
        <input type="checkbox" />
        <div class="item-main">
          <div class="item-title"><span class="mono"></span><span class="tag"></span></div>
          <div class="item-sub"></div>
          <div class="item-err" hidden></div>
          <details><summary>SQL</summary><pre class="sql"></pre></details>
        </div>
        <button type="button" class="ghost-btn small">Edit</button>`;
      const check = item.querySelector("input");
      check.checked = p.selected;
      check.addEventListener("change", () => { p.selected = check.checked; updateSaveButton(); });
      item.querySelector(".mono").textContent = toolLabel(p);
      const tag = item.querySelector(".tag");
      tag.textContent = p.test.ok ? `✓ ${p.test.rows} rows` : "✗ failed";
      tag.classList.add(p.test.ok ? "ok" : "err");
      item.querySelector(".item-sub").textContent = p.description;
      item.querySelector(".item-sub").title = p.description;
      if (!p.test.ok) {
        const errEl = item.querySelector(".item-err");
        errEl.hidden = false;
        errEl.textContent = p.test.error;
      }
      item.querySelector("pre.sql").textContent = p.sql;
      item.querySelector("button").addEventListener("click", () => openToolEditor(p, true, i));
      return item;
    }));
    updateSaveButton();
  }

  function updateSaveButton() {
    $("dbtSaveSelected").textContent = `Save selected (${proposals.filter((p) => p.selected).length})`;
  }

  async function saveSelected(e) {
    const chosen = proposals.filter((p) => p.selected);
    if (!chosen.length) return status("Select the tools to save.", "err");
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await call(`/api/dbtools/${enc(current)}/batch`, {
        method: "POST",
        body: JSON.stringify({ tools: chosen.map(({ name, description, sql, parameters, tables }) => ({ name, description, sql, parameters, tables, enabled: true })) }),
      });
      const failed = Object.entries(res.errors);
      proposals = proposals.filter((p) => !res.saved.includes(p.name));
      renderProposals();
      status(`Saved ${res.saved.length} tools.` + (failed.length ? ` Not saved: ${failed.map(([n, m]) => `${n} (${m})`).join("; ")}` : ""), failed.length ? "err" : "ok");
      await refreshTools();
      loadDbBadge();
    } catch (err) { status(err.message, "err"); } finally { btn.disabled = false; }
  }

  // ======================================================== SQL tool editor
  function paramRow(p = { name: "", type: "string", description: "", required: false }) {
    const row = document.createElement("div");
    row.className = "param-row";
    row.innerHTML = `
      <input class="p-name" placeholder="name" spellcheck="false" />
      <select class="p-type">${PARAM_TYPES.map((t) => `<option>${t}</option>`).join("")}</select>
      <input class="p-desc" placeholder="description" />
      <label class="p-req-label"><input type="checkbox" class="p-req" /> required</label>
      <button type="button" class="ghost-btn small danger" title="Remove">×</button>`;
    row.querySelector(".p-name").value = p.name;
    row.querySelector(".p-type").value = PARAM_TYPES.includes(p.type) ? p.type : "string";
    row.querySelector(".p-desc").value = p.description || "";
    row.querySelector(".p-req").checked = !!p.required;
    row.querySelector("button").addEventListener("click", () => row.remove());
    return row;
  }

  // t: a saved tool, a proposal (fromProposal), or null for a new one
  function openToolEditor(t, fromProposal = false, index = null) {
    editingTool = t && !fromProposal ? t.name : null;
    editingProposal = fromProposal ? index : null;
    status("");
    $("dteName").value = t?.name || "";
    $("dteDesc").value = t?.description || "";
    $("dteSql").value = t?.sql || SQL_TEMPLATE;
    $("dteEnabled").checked = t?.enabled !== false;
    const props = t?.parameters?.properties || {};
    const required = t?.parameters?.required || [];
    $("dteParams").replaceChildren(...Object.entries(props).map(([name, p]) =>
      paramRow({ name, type: p.type, description: p.description, required: required.includes(name) })));
    $("dteArgs").value = JSON.stringify(t?.example_args || Object.fromEntries(Object.keys(props).map((k) => [k, null])));
    $("dteOutput").hidden = true;
    if (!t) { // new tool: the template's %(code)s parameter
      $("dteParams").appendChild(paramRow({ name: "code", type: "string", description: "Code to find (empty = all)" }));
      $("dteArgs").value = '{"code": null}';
    }
    show("dbToolEditor");
    $("dteName").focus();
  }

  function readToolEditor() {
    const properties = {};
    const required = [];
    $("dteParams").querySelectorAll(".param-row").forEach((row) => {
      const name = row.querySelector(".p-name").value.trim();
      if (!name) return;
      const desc = row.querySelector(".p-desc").value.trim();
      properties[name] = { type: row.querySelector(".p-type").value, ...(desc ? { description: desc } : {}) };
      if (row.querySelector(".p-req").checked) required.push(name);
    });
    return {
      name: $("dteName").value.trim(),
      description: $("dteDesc").value.trim(),
      sql: $("dteSql").value,
      parameters: { type: "object", properties, required },
      enabled: $("dteEnabled").checked,
      tables: editingProposal != null ? proposals[editingProposal]?.tables || [] : [],
    };
  }

  async function saveTool() {
    const t = readToolEditor();
    if (!t.name) return status("Name is required.", "err");
    try {
      const { name, ...body } = t;
      await call(`/api/dbtools/${enc(current)}/${enc(name)}`, { method: "PUT", body: JSON.stringify(body) });
      if (editingTool && editingTool !== name) await call(`/api/dbtools/${enc(current)}/${enc(editingTool)}`, { method: "DELETE" });
      if (editingProposal != null) { proposals.splice(editingProposal, 1); renderProposals(); }
      status(`Saved ${name}. The agent can use it from your next message.`, "ok");
      show("dbToolsView");
      refreshTools();
    } catch (err) { status(err.message, "err"); }
  }

  async function runToolTest(e) {
    let args;
    try { args = JSON.parse($("dteArgs").value || "{}"); } catch { return status("Test arguments must be valid JSON.", "err"); }
    const btn = e.currentTarget;
    btn.disabled = true;
    status("Running on the database…");
    try {
      const { output } = await call(`/api/dbtools/${enc(current)}/test`, { method: "POST", body: JSON.stringify({ ...readToolEditor(), args }) });
      $("dteOutput").textContent = output;
      $("dteOutput").hidden = false;
      const failed = output.startsWith("Error");
      status(failed ? "The query failed (see output)." : "✓ Test finished.", failed ? "err" : "ok");
    } catch (err) { status(err.message, "err"); } finally { btn.disabled = false; }
  }

  // ======================================================== events
  async function loadDbBadge() {
    try { await fetchList(); } catch { /* ignore */ }
  }

  document.querySelectorAll("#dbKind button").forEach((b) => b.addEventListener("click", () => setKind(b.dataset.kind)));
  $("dbEye").addEventListener("click", () => {
    const showPw = $("dbPassword").type === "password";
    $("dbPassword").type = showPw ? "text" : "password";
    $("dbEye").classList.toggle("on", showPw);
  });
  $("dbAdd").addEventListener("click", () => openForm(null));
  $("dbConnect").addEventListener("click", connect);
  $("dbFormBack").addEventListener("click", () => { status(""); loadList(); });
  $("dbtBack").addEventListener("click", () => { status(""); loadList(); });
  $("dbtRefresh").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    status("Reading the schema…");
    try {
      const d = await call(`/api/databases/${enc(current)}/refresh`, { method: "POST" });
      status(`✓ ${d.tables} tables.`, "ok");
      $("dbtSub").textContent = `${d.host}${d.port ? `:${d.port}` : ""} · ${d.database} · ${d.tables} tables`;
      databases = databases.map((x) => (x.name === d.name ? d : x));
      refreshTools();
    } catch (err) { status(err.message, "err"); } finally { btn.disabled = false; }
  });
  $("dbtGenerate").addEventListener("click", generate);
  $("dbtCancel").addEventListener("click", cancelGenerate);
  $("dbtSaveSelected").addEventListener("click", saveSelected);
  $("dbtSelectAll").addEventListener("click", () => { proposals.forEach((p) => { p.selected = p.test.ok; }); renderProposals(); });
  $("dbtNew").addEventListener("click", () => openToolEditor(null));
  $("dteAddParam").addEventListener("click", () => $("dteParams").appendChild(paramRow()));
  $("dteBack").addEventListener("click", () => { status(""); show("dbToolsView"); });
  $("dteSave").addEventListener("click", saveTool);
  $("dteRun").addEventListener("click", runToolTest);
  document.addEventListener("nexus:settings-tab", (e) => {
    if (e.detail === "databases" && window.NexusAuth?.loggedIn) loadList();
  });
  if (window.NexusAuth?.loggedIn) loadDbBadge();
})();
