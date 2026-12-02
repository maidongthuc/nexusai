// NEXUS AI - Settings popup (Model / System prompt)
(function () {
  const API_BASE = "";
  const SETTINGS_KEY = window.NexusAuth.key("nexus_ai_settings"); // per user (API keys!)
  const TITLES = { model: "Model", prompt: "System prompt", skills: "Skills", files: "Files", documents: "Documents", tools: "Tools", databases: "Databases", mcp: "MCP servers" };
  const SERVER_TABS = ["skills", "files", "documents", "tools", "databases", "mcp"]; // saved on the server by their own buttons

  const $ = (id) => document.getElementById(id);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const defaults = () => ({
    model: { api_key: "", base_url: null, model: "", temperature: null },
    system_prompt: "",
  });

  // ---------- persistence ----------
  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY));
      const d = defaults();
      if (!raw || typeof raw !== "object" || !raw.model) return d;
      const { image_model, ...model } = raw.model; // image_model: no longer a setting (the Model is used)
      return { model: { ...d.model, ...model }, system_prompt: raw.system_prompt || "" };
    } catch { return defaults(); }
  }
  function persist(s) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* ignore */ }
  }

  let saved = load();
  const listeners = [];

  // ---------- helpers ----------
  function setStatus(text, kind = "info") {
    const s = $("settingsStatus");
    s.textContent = text;
    s.className = `status ${kind}`;
  }
  function normalizeBaseUrl(raw) {
    let url = (raw || "").trim();
    if (!url) return null;
    if (!/^https?:\/\//i.test(url)) url = (/^(localhost|127\.|0\.0\.0\.0|\d+\.\d+\.\d+\.\d+)/.test(url) ? "http://" : "https://") + url;
    return url.replace(/\/+$/, "");
  }
  async function postJSON(path, body) {
    const res = await fetch(`${API_BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = Array.isArray(data.detail) ? data.detail.map((d) => `${(d.loc || []).slice(1).join(".")}: ${d.msg}`).join("; ") : data.detail;
      throw new Error(detail || `Server error (${res.status})`);
    }
    return data;
  }
  async function withButton(btn, fn) {
    btn.disabled = true;
    try { await fn(); } finally { btn.disabled = false; }
  }

  // ---------- tabs ----------
  function showTab(tab) {
    if (!TITLES[tab]) tab = "model";
    document.querySelectorAll("#settingsModal .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    document.querySelectorAll("#settingsModal .pane").forEach((p) => { p.hidden = p.dataset.pane !== tab; });
    $("paneTitle").textContent = TITLES[tab];
    // Tools / databases are saved on the server: the footer's Save / Cancel are for model + prompt.
    $("saveSettings").hidden = $("cancelSettings").hidden = SERVER_TABS.includes(tab);
    setStatus("", "info");
    document.dispatchEvent(new CustomEvent("nexus:settings-tab", { detail: tab }));
  }
  document.querySelectorAll("#settingsModal .nav-item").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

  // ---------- model + prompt ----------
  function readModelForm() {
    const temp = $("sTemp").value.trim();
    return {
      api_key: $("sApiKey").value.trim(),
      base_url: normalizeBaseUrl($("sBaseUrl").value),
      model: $("sModel").value.trim(),
      temperature: temp === "" ? null : Number(temp),
    };
  }
  function fillForm() {
    const m = saved.model;
    $("sApiKey").value = m.api_key || "";
    $("sBaseUrl").value = m.base_url || "";
    $("sModel").value = m.model || "";
    $("sTemp").value = m.temperature ?? "";
    $("sSystem").value = saved.system_prompt || "";
    $("sApiKey").type = "password";
    $("toggleKey").textContent = "Show";
  }

  $("toggleKey").addEventListener("click", (e) => {
    const show = $("sApiKey").type === "password";
    $("sApiKey").type = show ? "text" : "password";
    e.currentTarget.textContent = show ? "Hide" : "Show";
  });
  $("loadModels").addEventListener("click", (e) => withButton(e.currentTarget, async () => {
    const f = readModelForm();
    if (!f.api_key) return setStatus("Enter OPENAI_API_KEY first.", "err");
    setStatus("Loading models…");
    try {
      const { models } = await postJSON("/api/models", { api_key: f.api_key, base_url: f.base_url });
      $("modelList").replaceChildren(...models.map((m) => Object.assign(document.createElement("option"), { value: m })));
      setStatus(`Found ${models.length} models. Click the Model field to pick one.`, "ok");
    } catch (err) { setStatus(err.message, "err"); }
  }));
  $("testSettings").addEventListener("click", (e) => withButton(e.currentTarget, async () => {
    const f = readModelForm();
    if (!f.api_key || !f.model) return setStatus("API key and model are required.", "err");
    setStatus("Testing…");
    try {
      const { reply } = await postJSON("/api/test", f);
      setStatus(`✓ Connected. Model replied: "${reply}"`, "ok");
    } catch (err) { setStatus(err.message, "err"); }
  }));

  // ---------- open / save ----------
  function open(tab = "model", message = "") {
    fillForm();
    showTab(tab);
    setStatus(message, "info");
    const modal = $("settingsModal");
    if (!modal.open) modal.showModal();
  }
  function close() { $("settingsModal").close(); }

  $("saveSettings").addEventListener("click", () => {
    const m = readModelForm();
    if (!m.api_key || !m.model) { showTab("model"); return setStatus("API key and model are required.", "err"); }
    if (m.temperature !== null && !(m.temperature >= 0 && m.temperature <= 2)) { showTab("model"); return setStatus("Temperature must be between 0 and 2.", "err"); }
    saved = { model: m, system_prompt: $("sSystem").value.trim() };
    persist(saved);
    listeners.forEach((fn) => fn(clone(saved)));
    close();
  });
  $("cancelSettings").addEventListener("click", close);
  $("closeSettings").addEventListener("click", close);

  // ---------- public API ----------
  window.NexusSettings = {
    get: () => clone(saved),
    isConfigured: () => !!(saved.model.api_key && saved.model.model),
    open,
    onSave: (fn) => listeners.push(fn),
    setStatus,
  };
})();
