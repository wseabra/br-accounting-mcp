const DEFAULT_PORTAL_URL = "https://app.accounting.example.com";
const DEFAULT_BASE_URL = "http://localhost:3003";

const STORAGE_KEYS = {
  portalUrl: "portalBaseUrl",
  baseUrl: "dinoBaseUrl",
  dashboardPassword: "dinoDashboardPassword",
  sendAllCookies: "sendAllCookies",
};

const els = {
  browserDot: document.getElementById("browserDot"),
  browserStatus: document.getElementById("browserStatus"),
  browserDetail: document.getElementById("browserDetail"),
  serverDot: document.getElementById("serverDot"),
  serverStatus: document.getElementById("serverStatus"),
  serverDetail: document.getElementById("serverDetail"),
  syncBtn: document.getElementById("syncBtn"),
  checkBtn: document.getElementById("checkBtn"),
  openPortalBtn: document.getElementById("openPortalBtn"),
  toggleSettingsBtn: document.getElementById("toggleSettingsBtn"),
  settingsPanel: document.getElementById("settingsPanel"),
  portalUrlInput: document.getElementById("portalUrlInput"),
  baseUrlInput: document.getElementById("baseUrlInput"),
  passwordInput: document.getElementById("passwordInput"),
  allCookiesCheckbox: document.getElementById("allCookiesCheckbox"),
  saveSettingsBtn: document.getElementById("saveSettingsBtn"),
  feedback: document.getElementById("feedback"),
  permissionBanner: document.getElementById("permissionBanner"),
  grantPermsBtn: document.getElementById("grantPermsBtn"),
};

let hasHostPermissions = true;

let currentConfig = {
  portalUrl: DEFAULT_PORTAL_URL,
  baseUrl: DEFAULT_BASE_URL,
  dashboardPassword: "",
  sendAllCookies: true,
};

let currentCookies = [];
let candidateStores = [];
let hasOauthToken = false;

function normalizeUrl(raw, fallback) {
  return (raw || fallback).trim().replace(/\/+$/, "");
}

function getRequiredOrigins() {
  const origins = [];
  for (const rawUrl of [currentConfig.portalUrl, currentConfig.baseUrl]) {
    try {
      const parsed = new URL(rawUrl);
      const originPattern = `${parsed.origin}/*`;
      if (!origins.includes(originPattern)) {
        origins.push(originPattern);
      }
    } catch {
      // ignore invalid URL
    }
  }
  return origins;
}

function setStatus(dotEl, textEl, detailEl, state, text, detail = "") {
  dotEl.className = `dot ${state}`;
  textEl.textContent = text;
  detailEl.textContent = detail;
}

function showFeedback(message, isOk) {
  els.feedback.textContent = message;
  els.feedback.className = `feedback show ${isOk ? "ok" : "err"}`;
}

function clearFeedback() {
  els.feedback.className = "feedback";
  els.feedback.textContent = "";
}

function flashBadge(text, color) {
  if (!browser.action?.setBadgeText) return;
  browser.action.setBadgeText({ text });
  browser.action.setBadgeBackgroundColor({ color });
  setTimeout(() => {
    browser.action.setBadgeText({ text: "" });
  }, 5000);
}

function formatDate(iso) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

async function loadConfig() {
  const stored = await browser.storage.local.get([
    STORAGE_KEYS.portalUrl,
    STORAGE_KEYS.baseUrl,
    STORAGE_KEYS.dashboardPassword,
    STORAGE_KEYS.sendAllCookies,
  ]);

  currentConfig = {
    portalUrl: normalizeUrl(stored[STORAGE_KEYS.portalUrl], DEFAULT_PORTAL_URL),
    baseUrl: normalizeUrl(stored[STORAGE_KEYS.baseUrl], DEFAULT_BASE_URL),
    dashboardPassword: stored[STORAGE_KEYS.dashboardPassword] || "",
    sendAllCookies:
      stored[STORAGE_KEYS.sendAllCookies] !== undefined
        ? Boolean(stored[STORAGE_KEYS.sendAllCookies])
        : true,
  };

  els.portalUrlInput.value = currentConfig.portalUrl;
  els.baseUrlInput.value = currentConfig.baseUrl;
  els.passwordInput.value = currentConfig.dashboardPassword;
  els.allCookiesCheckbox.checked = currentConfig.sendAllCookies;

  // Auto-open settings on first run when password is not set yet
  if (!currentConfig.dashboardPassword) {
    els.settingsPanel.classList.remove("hidden");
  }
}

function deduplicateCookies(cookies) {
  let portalHost = "";
  try {
    portalHost = new URL(currentConfig.portalUrl).hostname;
  } catch {
    // ignore
  }

  // Sort from least specific to most specific so most-specific / newest wins in the map
  const sorted = [...cookies].sort((a, b) => {
    const aExactHost = portalHost && a.domain === portalHost ? 1 : 0;
    const bExactHost = portalHost && b.domain === portalHost ? 1 : 0;
    if (aExactHost !== bExactHost) return aExactHost - bExactHost;

    const aPathLen = (a.path || "/").length;
    const bPathLen = (b.path || "/").length;
    if (aPathLen !== bPathLen) return aPathLen - bPathLen;

    const aExp = a.expirationDate || 0;
    const bExp = b.expirationDate || 0;
    return aExp - bExp;
  });

  const byName = new Map();
  for (const c of sorted) {
    if (!c.name) continue;
    byName.set(c.name, c);
  }
  return Array.from(byName.values());
}

async function getCookiesForStore(storeId) {
  // Query the exact API URL so cookies scoped to /api or /api/plataforma are included
  const apiUrl = `${currentConfig.portalUrl}/api/plataforma/dadosempresa/get`;
  const [apiCookies, rootCookies] = await Promise.all([
    browser.cookies.getAll({ url: apiUrl, storeId }),
    browser.cookies.getAll({ url: currentConfig.portalUrl, storeId }),
  ]);
  return deduplicateCookies([...(rootCookies || []), ...(apiCookies || [])]);
}

async function readPortalCookies() {
  try {
    // 1. Detect active tab's cookieStoreId (handles Firefox Containers & Private Windows!)
    let activeStoreId = "firefox-default";
    try {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (activeTab?.cookieStoreId) {
        activeStoreId = activeTab.cookieStoreId;
      }
    } catch {
      // fallback to default store
    }

    const candidates = [];
    const seenStores = new Set();

    const addStore = async (storeId) => {
      if (!storeId || seenStores.has(storeId)) return;
      seenStores.add(storeId);
      const storeCookies = await getCookiesForStore(storeId);
      const storeOauth = storeCookies.find((c) => c.name === "oauth-token" && c.value);
      if (storeOauth) {
        candidates.push({
          storeId,
          cookies: storeCookies,
          oauthCookie: storeOauth,
          exp: storeOauth.expirationDate || 0,
        });
      }
    };

    await addStore(activeStoreId);
    try {
      const allStores = await browser.cookies.getAllCookieStores();
      for (const store of allStores) {
        await addStore(store.id);
      }
    } catch {
      // ignore
    }

    // Prefer active non-default container first; otherwise sort by newest oauth-token expirationDate
    candidates.sort((a, b) => {
      const aActiveContainer = a.storeId === activeStoreId && activeStoreId !== "firefox-default" ? 1 : 0;
      const bActiveContainer = b.storeId === activeStoreId && activeStoreId !== "firefox-default" ? 1 : 0;
      if (aActiveContainer !== bActiveContainer) return bActiveContainer - aActiveContainer;
      return b.exp - a.exp;
    });

    candidateStores = candidates;
    const best = candidates[0] || null;
    currentCookies = best ? best.cookies : [];
    hasOauthToken = Boolean(best);

    if (best) {
      const { storeId: chosenStoreId, oauthCookie } = best;
      const expText = oauthCookie.expirationDate
        ? `expira ${formatDate(new Date(oauthCookie.expirationDate * 1000).toISOString())}`
        : "cookie de sessão";
      const storeLabel = chosenStoreId === "firefox-default" ? "padrão" : chosenStoreId;
      const multiNote =
        candidates.length > 1 ? ` • ${candidates.length} containers com sessão` : "";
      setStatus(
        els.browserDot,
        els.browserStatus,
        els.browserDetail,
        "ok",
        "Logado (oauth-token encontrado)",
        `${currentCookies.length} cookies • container: ${storeLabel} • ${oauthCookie.domain}${oauthCookie.path} (${expText})${multiNote}`,
      );
    } else {
      setStatus(
        els.browserDot,
        els.browserStatus,
        els.browserDetail,
        "warn",
        "Não logado no Portal",
        `Cookie oauth-token ausente. Faça login em ${currentConfig.portalUrl}.`,
      );
    }
  } catch (err) {
    hasOauthToken = false;
    setStatus(
      els.browserDot,
      els.browserStatus,
      els.browserDetail,
      "err",
      "Erro ao ler cookies",
      err instanceof Error ? err.message : String(err),
    );
  }

  updateButtonState();
}

function updateButtonState() {
  els.syncBtn.disabled = !hasHostPermissions || !hasOauthToken || !currentConfig.dashboardPassword;
}

async function checkHostPermissions() {
  try {
    const origins = getRequiredOrigins();
    hasHostPermissions =
      origins.length > 0 ? await browser.permissions.contains({ origins }) : true;
  } catch {
    hasHostPermissions = true;
  }
  if (hasHostPermissions) {
    els.permissionBanner.classList.remove("show");
  } else {
    els.permissionBanner.classList.add("show");
  }
  updateButtonState();
  return hasHostPermissions;
}

async function dinoRequest(apiPath, opts = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(currentConfig.dashboardPassword
      ? { "X-Dashboard-Password": currentConfig.dashboardPassword }
      : {}),
    ...(opts.headers || {}),
  };

  const url = `${currentConfig.baseUrl}${apiPath}`;
  const res = await fetch(url, {
    ...opts,
    headers,
    credentials: "omit",
  });

  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    throw new Error("Senha do Dashboard Dino incorreta (HTTP 401). Verifique nas configurações (⚙).");
  }
  if (!res.ok) {
    throw new Error(data.error || `Erro HTTP ${res.status}`);
  }
  return data;
}

function renderServerSession(session) {
  if (!session) {
    setStatus(els.serverDot, els.serverStatus, els.serverDetail, "warn", "Sem dados", "");
    return;
  }

  if (session.status === "active") {
    const empresa = session.empresa?.razaoSocial || "Empresa conectada";
    setStatus(
      els.serverDot,
      els.serverStatus,
      els.serverDetail,
      "ok",
      "Sessão Ativa",
      `${empresa} • validado ${formatDate(session.lastCheckedAt)}`,
    );
  } else if (session.status === "expired") {
    setStatus(
      els.serverDot,
      els.serverStatus,
      els.serverDetail,
      "err",
      "Sessão Expirada",
      `Último check: ${formatDate(session.lastCheckedAt)} • clique em Enviar Sessão`,
    );
  } else if (session.status === "unconfigured") {
    setStatus(
      els.serverDot,
      els.serverStatus,
      els.serverDetail,
      "warn",
      "Não configurada",
      "Nenhum cookie salvo no servidor ainda.",
    );
  } else {
    setStatus(
      els.serverDot,
      els.serverStatus,
      els.serverDetail,
      "err",
      "Erro na sessão",
      session.lastError || "",
    );
  }
}

async function fetchServerStatus() {
  if (!currentConfig.dashboardPassword) {
    setStatus(
      els.serverDot,
      els.serverStatus,
      els.serverDetail,
      "warn",
      "Configure a senha do Dino",
      "Informe a DASHBOARD_PASSWORD nas configurações abaixo.",
    );
    return;
  }

  setStatus(els.serverDot, els.serverStatus, els.serverDetail, "", "Consultando Dino...", "");
  try {
    const data = await dinoRequest("/api/status", { method: "GET" });
    renderServerSession(data.session);
  } catch (err) {
    setStatus(
      els.serverDot,
      els.serverStatus,
      els.serverDetail,
      "err",
      "Falha ao conectar no Dino",
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function syncCookiesToDino() {
  clearFeedback();
  await readPortalCookies();

  if (!hasOauthToken) {
    showFeedback(`Cookie oauth-token não encontrado. Faça login em ${currentConfig.portalUrl} primeiro.`, false);
    return;
  }

  els.syncBtn.disabled = true;
  els.syncBtn.textContent = "Enviando e validando...";

  try {
    const storesToTry = candidateStores.length > 0 ? candidateStores : [{ storeId: "firefox-default", cookies: currentCookies }];
    let lastRes = null;
    let sentCount = 0;

    for (const candidate of storesToTry) {
      const cookiesToSend = currentConfig.sendAllCookies
        ? candidate.cookies
        : candidate.cookies.filter((c) => c.name === "oauth-token");

      const payloadCookies = cookiesToSend.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
      }));
      sentCount = payloadCookies.length;

      lastRes = await dinoRequest("/api/session/cookie", {
        method: "POST",
        body: JSON.stringify({
          cookie: JSON.stringify(payloadCookies),
          userAgent: navigator.userAgent,
        }),
      });

      if (lastRes.authenticated) {
        break;
      }
    }

    renderServerSession(lastRes?.session);

    if (lastRes?.authenticated) {
      const empresa = lastRes.session?.empresa?.razaoSocial || "Portal Contábil";
      showFeedback(
        `Sessão atualizada e validada (${sentCount} cookie${sentCount > 1 ? "s" : ""}): ${empresa}.`,
        true,
      );
      flashBadge("OK", "#10b981");
    } else {
      showFeedback(
        `Cookies enviados, mas o portal rejeitou a sessão: ${lastRes?.session?.lastError || "sessão expirada"}. Dê F5 na aba do portal (para renovar/confirmar login) e clique em Enviar novamente.`,
        false,
      );
      flashBadge("!", "#ef4444");
    }
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : String(err), false);
    flashBadge("!", "#ef4444");
  } finally {
    els.syncBtn.textContent = "Enviar Sessão para o Dino";
    updateButtonState();
  }
}

async function checkServerLive() {
  clearFeedback();
  if (!currentConfig.dashboardPassword) {
    showFeedback("Configure a senha do Dashboard Dino primeiro.", false);
    els.settingsPanel.classList.remove("hidden");
    return;
  }

  els.checkBtn.disabled = true;
  els.checkBtn.textContent = "Testando...";
  try {
    const res = await dinoRequest("/api/session/check", { method: "POST", body: "{}" });
    renderServerSession(res.session);
    if (res.authenticated) {
      showFeedback(`Sessão válida no servidor (${res.session?.empresa?.razaoSocial || "ok"}).`, true);
    } else {
      showFeedback(`Sessão expirada no servidor: ${res.session?.lastError || "não autenticada"}.`, false);
    }
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : String(err), false);
  } finally {
    els.checkBtn.disabled = false;
    els.checkBtn.textContent = "Testar Dino";
  }
}

els.toggleSettingsBtn.addEventListener("click", () => {
  els.settingsPanel.classList.toggle("hidden");
});

els.saveSettingsBtn.addEventListener("click", async () => {
  clearFeedback();
  const portalUrl = normalizeUrl(els.portalUrlInput.value, DEFAULT_PORTAL_URL);
  const baseUrl = normalizeUrl(els.baseUrlInput.value, DEFAULT_BASE_URL);
  const dashboardPassword = els.passwordInput.value.trim();
  const sendAllCookies = els.allCookiesCheckbox.checked;

  await browser.storage.local.set({
    [STORAGE_KEYS.portalUrl]: portalUrl,
    [STORAGE_KEYS.baseUrl]: baseUrl,
    [STORAGE_KEYS.dashboardPassword]: dashboardPassword,
    [STORAGE_KEYS.sendAllCookies]: sendAllCookies,
  });

  currentConfig = { portalUrl, baseUrl, dashboardPassword, sendAllCookies };
  await checkHostPermissions();
  els.settingsPanel.classList.add("hidden");
  showFeedback("Configurações salvas localmente no Firefox.", true);
  await Promise.all([readPortalCookies(), fetchServerStatus()]);
});

els.syncBtn.addEventListener("click", () => {
  void syncCookiesToDino();
});

els.checkBtn.addEventListener("click", () => {
  void checkServerLive();
});

els.openPortalBtn.addEventListener("click", () => {
  void browser.tabs.create({ url: `${currentConfig.portalUrl}/painel-de-controle/` });
});

els.grantPermsBtn.addEventListener("click", async () => {
  try {
    const granted = await browser.permissions.request({ origins: getRequiredOrigins() });
    if (granted) {
      await checkHostPermissions();
      await Promise.all([readPortalCookies(), fetchServerStatus()]);
    }
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : String(err), false);
  }
});

async function init() {
  await loadConfig();
  await checkHostPermissions();
  await Promise.all([readPortalCookies(), fetchServerStatus()]);
}

void init();
