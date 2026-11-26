// NEXUS AI - login state. The server embeds window.NEXUS_USER in the page (null for guests).
// Guests see the chat UI; sending a message or opening Settings opens the login dialog.
// Loaded before settings.js / app.js.
(function () {
  const user = window.NEXUS_USER || null;
  const DRAFT_KEY = "nexus_ai_login_draft"; // message typed before logging in, restored after the reload

  // Browser storage is kept per user, so people sharing a computer don't see each other's chats or API keys.
  const key = (name) => `${name}:${user ? user.id : "guest"}`;

  // One-time move of data saved before login existed (un-namespaced keys) to the first user who logs in here.
  if (user) {
    try {
      for (const name of ["nexus_ai_settings", "nexus_ai_chats"]) {
        const old = localStorage.getItem(name);
        if (old !== null && localStorage.getItem(key(name)) === null) localStorage.setItem(key(name), old);
        localStorage.removeItem(name);
      }
    } catch { /* storage unavailable */ }
  }

  const $ = (id) => document.getElementById(id);
  const realFetch = window.fetch.bind(window);

  // ---------- login / sign-up dialog ----------
  let mode = "login"; // "login" | "register"
  let cfg = { signup: false, domains: [], min_password: 8 };
  const cfgReady = realFetch("/api/auth/config").then((r) => r.json()).then((d) => { cfg = { ...cfg, ...d }; }).catch(() => {});

  function setStatus(text, kind = "") {
    const s = $("loginStatus");
    if (s) { s.textContent = text; s.className = `status ${kind}`; }
  }

  function setMode(m) {
    mode = m === "register" && cfg.signup ? "register" : "login";
    const reg = mode === "register";
    $("loginTitleText").textContent = reg ? "Create your" : "Log in to";
    $("loginTitleEnd").textContent = reg ? " account" : "";
    $("signupNameField").hidden = !reg;
    $("signupRepeatField").hidden = !reg;
    $("signupPwHint").hidden = !reg;
    $("signupPwHint").textContent = `at least ${cfg.min_password} characters`;
    $("loginPassword").autocomplete = reg ? "new-password" : "current-password";
    $("loginSubmit").textContent = reg ? "Create account" : "Log in";
    $("signupNote").hidden = !(reg && cfg.domains.length);
    $("signupNote").textContent = `Only ${cfg.domains.map((d) => "@" + d).join(", ")} emails can sign up.`;
    const sw = $("loginSwitch");
    if (!cfg.signup) {
      sw.textContent = "No account yet? Ask your administrator to create one for you.";
    } else {
      sw.innerHTML = reg
        ? 'Already have an account? <button type="button" id="switchMode">Log in</button>'
        : 'No account yet? <button type="button" id="switchMode">Create one</button>';
      $("switchMode").addEventListener("click", () => {
        setMode(reg ? "login" : "register");
        setStatus("");
        (reg ? $("loginEmail") : $("signupName")).focus();
      });
    }
  }

  // Open the dialog. `draft` = text the user was about to send (kept across the reload).
  async function requireLogin(message = "", draft = "", startMode = "login") {
    try { if (draft) sessionStorage.setItem(DRAFT_KEY, draft); } catch { /* ignore */ }
    const dlg = $("loginModal");
    if (!dlg) return false;
    await cfgReady;
    $("loginForm").reset();
    $("loginSubmit").disabled = false;
    setMode(startMode);
    setStatus(message, "info");
    document.querySelectorAll("dialog[open]").forEach((d) => d !== dlg && d.close());
    if (!dlg.open) dlg.showModal();
    (mode === "register" ? $("signupName") : $("loginEmail")).focus();
    return false;
  }

  async function submitLogin(e) {
    e.preventDefault();
    const reg = mode === "register";
    const email = $("loginEmail").value.trim();
    const password = $("loginPassword").value;
    if (!email || !password) return setStatus("Enter your email and password.", "err");
    const body = { email, password };
    if (reg) {
      if (password.length < cfg.min_password) return setStatus(`Password must be at least ${cfg.min_password} characters.`, "err");
      if (password !== $("signupRepeat").value) return setStatus("The passwords do not match.", "err");
      body.name = $("signupName").value.trim();
    }
    const btn = $("loginSubmit");
    btn.disabled = true;
    setStatus(reg ? "Creating your account…" : "Logging in…", "info");
    try {
      const res = await realFetch(reg ? "/api/auth/register" : "/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(Array.isArray(data.detail) ? "Check the fields and try again." : data.detail || `Error ${res.status}`);
      location.reload(); // scripts start again with the user's settings and chats
    } catch (err) {
      setStatus(err.message, "err");
      btn.disabled = false;
    }
  }

  // Session expired / logged out elsewhere, or a guest reached a protected API -> ask to log in.
  window.fetch = async (input, init) => {
    const res = await realFetch(input, init);
    const url = typeof input === "string" ? input : input?.url || "";
    if (res.status === 401 && url.includes("/api/") && !url.includes("/api/auth/")) {
      requireLogin(user ? "Your session ended. Please log in again." : "Log in to continue.");
    }
    return res;
  };

  async function logout() {
    try { await realFetch("/api/auth/logout", { method: "POST" }); } catch { /* ignore */ }
    location.reload();
  }

  async function changePassword(current_password, new_password) {
    const res = await realFetch("/api/auth/password", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password, new_password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `Error ${res.status}`);
  }

  function takeDraft() {
    try {
      const d = sessionStorage.getItem(DRAFT_KEY);
      sessionStorage.removeItem(DRAFT_KEY);
      return user ? d || "" : "";
    } catch { return ""; }
  }

  // ---------- sidebar account box / login button ----------
  function initials(name) {
    const parts = (name || "?").trim().split(/\s+/);
    return ((parts[0]?.[0] || "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "?";
  }

  function initUi() {
    $("loginForm").addEventListener("submit", submitLogin);
    $("loginClose").addEventListener("click", () => $("loginModal").close());
    $("loginBtn").addEventListener("click", () => requireLogin());
    $("signupBtn").addEventListener("click", () => requireLogin("", "", "register"));

    if (!user) {
      $("guestActions").hidden = false;
      cfgReady.then(() => { $("signupBtn").hidden = !cfg.signup; });
      $("accountBox").hidden = true;
      $("modelInfo").textContent = "Log in to start";
      // Guests can look around; anything that needs the server asks them to log in first.
      const gate = { settingsBtn: "Log in to open Settings.", attachBtn: "Log in to attach files." };
      document.addEventListener("click", (e) => {
        const target = e.target.closest?.(Object.keys(gate).map((id) => `#${id}`).join(","));
        if (!target) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        requireLogin(gate[target.id]);
      }, true);
      return;
    }

    $("guestActions").hidden = true;
    $("accountBox").hidden = false;
    $("accountAvatar").textContent = initials(user.name);
    $("accountName").textContent = user.name;
    $("accountEmail").textContent = user.email;
    $("accountBox").title = `${user.name} <${user.email}>${user.role === "admin" ? " · admin" : ""}`;
    $("logoutBtn").addEventListener("click", logout);

    const dlg = $("passwordModal");
    const status = (t, k = "") => { $("pwStatus").textContent = t; $("pwStatus").className = `status ${k}`; };
    $("passwordBtn").addEventListener("click", () => {
      $("passwordForm").reset();
      status("");
      dlg.showModal();
      $("pwCurrent").focus();
    });
    $("pwCancel").addEventListener("click", () => dlg.close());
    $("pwClose").addEventListener("click", () => dlg.close());
    $("passwordForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const cur = $("pwCurrent").value, next = $("pwNew").value;
      if (next !== $("pwRepeat").value) return status("The new passwords do not match.", "err");
      const btn = $("pwSave");
      btn.disabled = true;
      status("Saving…", "info");
      try {
        await changePassword(cur, next);
        status("Password changed. Other devices were logged out.", "ok");
        setTimeout(() => dlg.close(), 1200);
      } catch (err) {
        status(err.message, "err");
      } finally { btn.disabled = false; }
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initUi);
  else initUi();

  window.NexusAuth = { user, loggedIn: !!user, key, logout, requireLogin, takeDraft };
})();
