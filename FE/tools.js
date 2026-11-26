// NEXUS AI - Settings > Tools: the user's own tools, saved on the server (per user, for every
// conversation, like long-term memory). The code runs in the agent's sandbox, never in the browser.
(function () {
  const $ = (id) => document.getElementById(id);
  const TYPES = ["string", "number", "integer", "boolean", "array", "object"];
  const TEMPLATE = `import json
import sys

args = json.load(sys.stdin)  # the parameters, e.g. {"amount": 100}

# ... your code ...
result = args

print(json.dumps(result, ensure_ascii=False))
`;

  let editing = null; // name of the saved tool being edited, or null for a new one

  const status = (text, kind = "info") => window.NexusSettings.setStatus(text, kind);

  async function call(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: options.body ? { "Content-Type": "application/json" } : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join("; ") : data.detail;
      throw new Error(detail || `Error ${res.status}`);
    }
    return data;
  }
  const toolUrl = (name) => `/api/tools/${encodeURIComponent(name)}`;

  // ---------- list ----------
  function showList() {
    $("toolEditor").hidden = true;
    $("toolsListView").hidden = false;
    editing = null;
  }

  async function loadList() {
    const list = $("toolsList");
    try {
      const { tools } = await call("/api/tools");
      $("toolsBadge").textContent = tools.length || "";
      if (!tools.length) {
        list.innerHTML = '<div class="empty">No tools yet. Click "+ New tool", or ask the agent to create one.</div>';
        return;
      }
      list.replaceChildren(...tools.map(renderItem));
    } catch (err) {
      list.innerHTML = '<div class="empty"></div>';
      list.firstChild.textContent = `⚠ ${err.message}`;
    }
  }

  function renderItem(t) {
    const item = document.createElement("div");
    item.className = "item";
    item.innerHTML = `
      <label class="switch" title="Enabled"><input type="checkbox" /><span></span></label>
      <div class="item-main">
        <div class="item-title mono"></div>
        <div class="item-sub"></div>
      </div>
      <button type="button" class="ghost-btn small">Edit</button>
      <button type="button" class="ghost-btn small danger">Delete</button>`;
    const params = Object.keys(t.parameters?.properties || {});
    item.querySelector(".item-title").textContent = `${t.name}(${params.join(", ")})`;
    const sub = item.querySelector(".item-sub");
    sub.textContent = t.error ? `⚠ ${t.error}` : t.description;
    if (t.error) sub.style.color = "#f87171";
    sub.title = sub.textContent;

    const toggle = item.querySelector("input");
    toggle.checked = t.enabled;
    toggle.disabled = !!t.error;
    toggle.addEventListener("change", async () => {
      try {
        await call(toolUrl(t.name), { method: "PATCH", body: JSON.stringify({ enabled: toggle.checked }) });
        status(`${t.name} ${toggle.checked ? "enabled" : "disabled"}.`, "ok");
      } catch (err) {
        toggle.checked = !toggle.checked;
        status(err.message, "err");
      }
    });
    const [edit, del] = item.querySelectorAll("button");
    edit.addEventListener("click", () => openEditor(t.name));
    del.addEventListener("click", async () => {
      if (!confirm(`Delete the tool "${t.name}"?`)) return;
      try {
        await call(toolUrl(t.name), { method: "DELETE" });
        status(`Deleted ${t.name}.`, "ok");
        loadList();
      } catch (err) { status(err.message, "err"); }
    });
    return item;
  }

  // ---------- editor ----------
  function paramRow(p = { name: "", type: "string", description: "", required: true }) {
    const row = document.createElement("div");
    row.className = "param-row";
    row.innerHTML = `
      <input class="p-name" placeholder="name" spellcheck="false" />
      <select class="p-type">${TYPES.map((t) => `<option>${t}</option>`).join("")}</select>
      <input class="p-desc" placeholder="description" />
      <label class="p-req-label"><input type="checkbox" class="p-req" /> required</label>
      <button type="button" class="ghost-btn small danger" title="Remove">×</button>`;
    row.querySelector(".p-name").value = p.name;
    row.querySelector(".p-type").value = TYPES.includes(p.type) ? p.type : "string";
    row.querySelector(".p-desc").value = p.description || "";
    row.querySelector(".p-req").checked = !!p.required;
    row.querySelector("button").addEventListener("click", () => row.remove());
    return row;
  }

  function fillEditor(t) {
    $("tName").value = t.name || "";
    $("tDesc").value = t.description || "";
    $("tCode").value = t.code || TEMPLATE;
    $("tEnabled").checked = t.enabled !== false;
    const props = t.parameters?.properties || {};
    const required = t.parameters?.required || [];
    $("tParams").replaceChildren(...Object.entries(props).map(([name, p]) =>
      paramRow({ name, type: p.type, description: p.description, required: required.includes(name) })));
    // test arguments: an example with every parameter
    const example = Object.fromEntries(Object.entries(props).map(([name, p]) =>
      [name, { number: 1, integer: 1, boolean: true, array: [], object: {} }[p.type] ?? ""]));
    $("tArgs").value = JSON.stringify(example);
    $("tOutput").hidden = true;
  }

  async function openEditor(name) {
    status("");
    $("toolsListView").hidden = true;
    $("toolEditor").hidden = false;
    editing = name || null;
    if (!name) { fillEditor({}); $("tName").focus(); return; }
    try {
      fillEditor(await call(toolUrl(name)));
    } catch (err) { status(err.message, "err"); showList(); }
  }

  function readEditor() {
    const properties = {};
    const required = [];
    $("tParams").querySelectorAll(".param-row").forEach((row) => {
      const name = row.querySelector(".p-name").value.trim();
      if (!name) return;
      const desc = row.querySelector(".p-desc").value.trim();
      properties[name] = { type: row.querySelector(".p-type").value, ...(desc ? { description: desc } : {}) };
      if (row.querySelector(".p-req").checked) required.push(name);
    });
    return {
      name: $("tName").value.trim(),
      description: $("tDesc").value.trim(),
      parameters: { type: "object", properties, required },
      code: $("tCode").value,
      enabled: $("tEnabled").checked,
    };
  }

  async function save() {
    const t = readEditor();
    if (!t.name) return status("Name is required.", "err");
    if (t.name !== editing && !(await nameIsFree(t.name))) {
      return status(`A tool named "${t.name}" already exists.`, "err");
    }
    try {
      const { name, ...body } = t;
      await call(toolUrl(name), { method: "PUT", body: JSON.stringify(body) });
      if (editing && editing !== name) await call(toolUrl(editing), { method: "DELETE" }); // renamed
      status(`Saved ${name}. The agent can use it from your next message.`, "ok");
      showList();
      loadList();
    } catch (err) { status(err.message, "err"); }
  }

  async function nameIsFree(name) {
    try { await call(toolUrl(name)); return false; } catch { return true; }
  }

  async function runTest(e) {
    const btn = e.currentTarget;
    let args;
    try { args = JSON.parse($("tArgs").value || "{}"); } catch { return status("Test arguments must be valid JSON.", "err"); }
    const out = $("tOutput");
    btn.disabled = true;
    status("Running in the sandbox…");
    try {
      const { output } = await call("/api/tools/test", { method: "POST", body: JSON.stringify({ ...readEditor(), args }) });
      out.textContent = output;
      out.hidden = false;
      status(output.startsWith("Error") ? "The tool failed (see output)." : "✓ Test finished.", output.startsWith("Error") ? "err" : "ok");
    } catch (err) {
      status(err.message, "err");
    } finally { btn.disabled = false; }
  }

  $("toolNew").addEventListener("click", () => openEditor(null));
  $("tAddParam").addEventListener("click", () => $("tParams").appendChild(paramRow()));
  $("tCancel").addEventListener("click", () => { showList(); status(""); });
  $("tSave").addEventListener("click", save);
  $("tRun").addEventListener("click", runTest);
  document.addEventListener("nexus:settings-tab", (e) => {
    if (e.detail === "tools" && window.NexusAuth?.loggedIn) { showList(); loadList(); }
  });
})();
