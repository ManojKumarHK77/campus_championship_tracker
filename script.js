"use strict";

/*
  Campus Championship Tracker
  One reusable knockout engine powers all sports across Men's & Women's divisions.
  Data is persisted to Supabase Postgres (app_store & notifications) with Realtime sync
  and localStorage fallback when offline or prior to table setup.
*/

const SUPABASE_URL = "https://ixtzxhevxufqnfuknpuh.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_E6_wt5CeP_V93cV_nWd8aA_5FMSttk1";
const SUPABASE_SDK_URLS = [
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js",
  "https://unpkg.com/@supabase/supabase-js@2/dist/umd/supabase.js",
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"
];

let sb = null;
let supabaseInitPromise = null;
let supabaseStoreReady = false;
let supabaseNotifReady = false;
let remoteStore = {};
let remoteNotifications = [];
let realtimeChannel = null;
let listenersBound = false;
let deferredInstallPrompt = null;
let cloudPollTimer = null;
let lastCloudSnapshot = "";

function createSafeAuthStorage() {
  const memoryFallback = {};
  return {
    getItem(key) {
      try {
        return localStorage.getItem(key);
      } catch (error) {
        return Object.prototype.hasOwnProperty.call(memoryFallback, key) ? memoryFallback[key] : null;
      }
    },
    setItem(key, value) {
      memoryFallback[key] = value;
      try {
        localStorage.setItem(key, value);
      } catch (error) {
        // Fallback already stored in memory
      }
    },
    removeItem(key) {
      delete memoryFallback[key];
      try {
        localStorage.removeItem(key);
      } catch (error) {
        // Ignore restricted storage on file://
      }
    }
  };
}

function createSupabaseClientSafe() {
  if (sb) return sb;
  if (!window.supabase || typeof window.supabase.createClient !== "function") return null;
  try {
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        storage: createSafeAuthStorage(),
        // Avoid navigator.locks deadlocks/SecurityError on file:// and multi-tab previews
        lock: async (_name, _acquireTimeout, fn) => await fn(),
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    });
    return sb;
  } catch (error) {
    console.warn("Could not initialize Supabase client:", error);
    sb = null;
    return null;
  }
}

function loadScriptOnce(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => {
      script.remove();
      reject(new Error("Failed to load " + url));
    };
    document.head.appendChild(script);
  });
}

async function ensureSupabaseClient() {
  if (sb) return sb;
  if (createSupabaseClientSafe()) return sb;
  if (!supabaseInitPromise) {
    supabaseInitPromise = (async () => {
      for (const sdkUrl of SUPABASE_SDK_URLS) {
        if (window.supabase && typeof window.supabase.createClient === "function") break;
        try {
          await loadScriptOnce(sdkUrl);
        } catch (error) {
          console.warn(error.message);
        }
      }
      const created = createSupabaseClientSafe();
      if (!created) supabaseInitPromise = null;
      return created;
    })();
  }
  return await supabaseInitPromise;
}

createSupabaseClientSafe();

function mirrorLocalKey(key, value) {
  try {
    localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
  } catch (error) {
    console.warn("Local mirror failed:", error);
  }
}

async function syncAppKeyToSupabase(key, value) {
  try {
    const client = await ensureSupabaseClient();
    if (!client) {
      showToast("Cloud sync unavailable: Supabase SDK not loaded.", "error");
      return;
    }
    const { error } = await client
      .from("app_store")
      .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) {
      console.error("Supabase save error:", error);
      showToast("Cloud save failed: " + error.message, "error");
    }
  } catch (error) {
    console.error("Supabase network save error:", error);
    showToast("Cloud save failed. Check internet connection.", "error");
  }
}

async function removeAppKeyFromSupabase(key) {
  try {
    const client = await ensureSupabaseClient();
    if (!client) return;
    const { error } = await client.from("app_store").delete().eq("key", key);
    if (error) {
      console.error("Supabase delete error:", error);
      showToast("Cloud delete failed: " + error.message, "error");
    }
  } catch (error) {
    console.error("Supabase network delete error:", error);
    showToast("Cloud delete failed. Check internet connection.", "error");
  }
}

function persistJsonKey(key, value, errorToastMessage) {
  remoteStore[key] = value;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.error("Could not save locally:", error);
    if (!sb) {
      showToast(errorToastMessage, "error");
      return false;
    }
  }
  syncAppKeyToSupabase(key, value);
  return true;
}

function mapNotifRowToClient(row) {
  return {
    id: String(row.id),
    title: typeof row.title === "string" ? row.title.trim() : "",
    sport: row.sport || "General",
    division: row.division || "Both",
    type: row.type || "Schedule",
    venue: row.venue || "",
    timing: row.timing || "",
    message: row.message || "",
    pinned: Boolean(row.pinned),
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.updated_at || row.created_at || new Date().toISOString()
  };
}

function mapNotifClientToRow(item) {
  return {
    id: String(item.id),
    title: item.title,
    sport: item.sport || "General",
    division: item.division || "Both",
    type: item.type || "Schedule",
    venue: item.venue || "",
    timing: item.timing || "",
    message: item.message || "",
    pinned: Boolean(item.pinned),
    created_at: item.createdAt || new Date().toISOString(),
    updated_at: item.updatedAt || new Date().toISOString()
  };
}

function normalizeAndSortNotifications(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter(item => item && typeof item === "object" && typeof item.title === "string" && item.title.trim())
    .map(item => ({
      id: String(item.id || ("notif_" + Date.now())),
      title: item.title.trim(),
      sport: typeof item.sport === "string" && item.sport ? item.sport : "General",
      division: typeof item.division === "string" && item.division ? item.division : "Both",
      type: typeof item.type === "string" && item.type ? item.type : "Schedule",
      venue: typeof item.venue === "string" ? item.venue.trim() : "",
      timing: typeof item.timing === "string" ? item.timing.trim() : "",
      message: typeof item.message === "string" ? item.message.trim() : "",
      pinned: Boolean(item.pinned),
      createdAt: item.createdAt || item.created_at || new Date().toISOString(),
      updatedAt: item.updatedAt || item.updated_at || item.createdAt || item.created_at || new Date().toISOString()
    }))
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime();
    });
}

async function loadNotificationsFromSupabase() {
  const client = await ensureSupabaseClient();
  if (!client) return false;
  const { data, error } = await client.from("notifications").select("*");
  if (error) {
    console.warn("Supabase notifications load skipped:", error.message);
    return false;
  }
  supabaseNotifReady = true;
  remoteNotifications = normalizeAndSortNotifications((data || []).map(mapNotifRowToClient));
  mirrorLocalKey("cct_notifications", remoteNotifications);
  return true;
}

async function loadRemoteData() {
  const client = await ensureSupabaseClient();
  if (!client) {
    return {
      ok: false,
      errorMessage: "Supabase SDK failed to load. Check internet connection and try again."
    };
  }
  const errors = [];
  try {
    const [storeRes, notifRes] = await Promise.all([
      client.from("app_store").select("key, value"),
      client.from("notifications").select("*")
    ]);

    if (!storeRes.error && Array.isArray(storeRes.data)) {
      const nextStore = {};
      storeRes.data.forEach(row => {
        if (row && row.key) {
          nextStore[row.key] = row.value;
          mirrorLocalKey(row.key, row.value);
        }
      });
      remoteStore = nextStore;
      supabaseStoreReady = true;
    } else if (storeRes.error) {
      console.warn("Supabase app_store load skipped:", storeRes.error.message);
      errors.push("app_store: " + storeRes.error.message);
    }

    if (!notifRes.error && Array.isArray(notifRes.data)) {
      supabaseNotifReady = true;
      remoteNotifications = normalizeAndSortNotifications(notifRes.data.map(mapNotifRowToClient));
      mirrorLocalKey("cct_notifications", remoteNotifications);
    } else if (notifRes.error) {
      console.warn("Supabase notifications load skipped:", notifRes.error.message);
      errors.push("notifications: " + notifRes.error.message);
    }

    return {
      ok: supabaseStoreReady || supabaseNotifReady,
      errorMessage: errors.join(" | ")
    };
  } catch (error) {
    console.warn("Supabase initial sync unavailable:", error);
    return {
      ok: false,
      errorMessage: error?.message || "Network request to Supabase failed."
    };
  }
}

async function syncNowFromCloud(options = {}) {
  const { announce = false, showErrors = false } = options;
  const result = await loadRemoteData();
  if (!result.ok) {
    if (showErrors || announce) {
      showToast(
        result.errorMessage
          ? "Sync failed: " + result.errorMessage
          : "Could not reach Supabase cloud right now.",
        "error"
      );
    }
    return false;
  }
  if (result.errorMessage && showErrors) {
    showToast("Partial sync warning: " + result.errorMessage, "warning");
  }
  const snapshot = JSON.stringify({ store: remoteStore, notif: remoteNotifications });
  if (snapshot !== lastCloudSnapshot) {
    lastCloudSnapshot = snapshot;
    refreshAllViewsAfterConfigChange();
  }
  if (announce && !result.errorMessage) {
    showToast("Synced latest live scores from cloud.", "success");
  }
  return true;
}

async function subscribeToRealtime() {
  const client = await ensureSupabaseClient();
  if (!client || realtimeChannel) return;
  realtimeChannel = client
    .channel("sai-olampiya-sync")
    .on("postgres_changes", { event: "*", schema: "public", table: "app_store" }, payload => {
      if (payload.eventType === "DELETE" && payload.old?.key) {
        delete remoteStore[payload.old.key];
        try {
          localStorage.removeItem(payload.old.key);
        } catch (error) {
          console.warn("Local delete mirror failed:", error);
        }
      } else if (payload.new?.key) {
        remoteStore[payload.new.key] = payload.new.value;
        mirrorLocalKey(payload.new.key, payload.new.value);
      }
      refreshAllViewsAfterConfigChange();
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "notifications" }, async () => {
      if (await loadNotificationsFromSupabase()) {
        renderNotifications();
        renderAdminStats();
      }
    })
    .subscribe();
}

const DEFAULT_DEPARTMENTS = [
  { id: "CSE", name: "CSE Ignites", short: "CSE", color: "#2563eb" },
  { id: "AIML", name: "AIML Falcons", short: "AI", color: "#9333ea" },
  { id: "ISE", name: "ISE Titans", short: "ISE", color: "#16a34a" },
  { id: "IOT", name: "IoT Innovators", short: "IoT", color: "#0891b2" },
  { id: "ECE", name: "ECE Hunters", short: "ECE", color: "#ea580c" },
  { id: "EEE", name: "EEE Chargers", short: "EEE", color: "#ca8a04" },
  { id: "MECH", name: "MECH Warriors", short: "ME", color: "#dc2626" },
  { id: "SH", name: "S&H Strikers", short: "S&H", color: "#db2777" }
];

const DEFAULT_QF_PAIRINGS = {
  qf1: ["CSE", "AIML"],
  qf2: ["ISE", "IOT"],
  qf3: ["ECE", "EEE"],
  qf4: ["MECH", "SH"]
};

const ALL_SPORTS_CATALOG = [
  { id: "volleyball", name: "Volleyball", emoji: "🏐", image: "yuzi.webp", desc: "Spike your way to the championship" },
  { id: "kabaddi", name: "Kabaddi", emoji: "🤼", image: "assets/kabaddi.jpg", desc: "Strength, strategy and teamwork" },
  { id: "cricket", name: "Cricket", emoji: "🏏", image: "assets/msd.jpg", desc: "Every run counts" },
  { id: "throw-ball", name: "Throw Ball", emoji: "🤾‍♀️", image: "throwball.jxl", fallbackImage: "assets/throw-ball.svg", desc: "Aim, pass and win the rally" },
  { id: "kho-kho", name: "Kho-Kho", emoji: "🏃", image: "kho-kho.jpg", desc: "Speed, agility and teamwork" },
  { id: "football", name: "Football", emoji: "⚽", image: "assets/football.jpg", desc: "Chase the winning goal" },
  { id: "tug-of-war", name: "Tug of War", emoji: "🪢", image: "assets/tug-of-war.jpg", desc: "Pull together, win together" }
];

const DIVISION_CONFIG = {
  men: {
    id: "men",
    label: "Men's",
    title: "MEN'S DIVISION",
    prefix: "cct_",
    sportIds: ["volleyball", "kabaddi", "cricket", "kho-kho", "football", "tug-of-war"]
  },
  women: {
    id: "women",
    label: "Women's",
    title: "WOMEN'S DIVISION",
    prefix: "cct_women_",
    sportIds: ["volleyball", "kabaddi", "throw-ball", "kho-kho", "tug-of-war"]
  }
};

function getSavedDivision() {
  try {
    const saved = sessionStorage.getItem("cct_division");
    return saved === "women" ? "women" : "men";
  } catch (error) {
    return "men";
  }
}

function saveCurrentDivision(division) {
  try {
    sessionStorage.setItem("cct_division", division);
  } catch (error) {
    console.warn("Could not persist division:", error);
  }
}

let currentDivision = getSavedDivision();
let leaderboardScope = currentDivision;
const DEFAULT_ACTIVE_YEAR = "2026";
let selectedPastYear = "2023";

function getActiveYear() {
  const remoteVal = remoteStore["cct_active_year"];
  if (typeof remoteVal === "string" && /^\d{4}$/.test(remoteVal)) return remoteVal;
  if (supabaseStoreReady) return DEFAULT_ACTIVE_YEAR;
  try {
    const saved = localStorage.getItem("cct_active_year");
    return saved && /^\d{4}$/.test(saved) ? saved : DEFAULT_ACTIVE_YEAR;
  } catch (error) {
    return DEFAULT_ACTIVE_YEAR;
  }
}

function saveActiveYear(year) {
  const clean = String(year);
  remoteStore["cct_active_year"] = clean;
  try {
    localStorage.setItem("cct_active_year", clean);
  } catch (error) {
    console.error("Could not save active year:", error);
    if (!sb) {
      showToast("Unable to save championship year. Check browser storage settings.", "error");
      return false;
    }
  }
  syncAppKeyToSupabase("cct_active_year", clean);
  return true;
}

function getPastChampionsMap() {
  return safeRead("cct_past_champions", {});
}

function savePastChampionsMap(map) {
  return persistJsonKey(
    "cct_past_champions",
    map,
    "Unable to save previous champions record. Check browser storage settings."
  );
}

function updateYearBranding() {
  const year = getActiveYear();
  document.title = `Sai Olampiya ${year} | Campus Championship Tracker`;
  document.querySelectorAll(".sai-year-text").forEach(el => {
    el.textContent = year;
  });
  const yearSelect = document.getElementById("adminActiveYearSelect");
  if (yearSelect) {
    if (![...yearSelect.options].some(opt => opt.value === year)) {
      const opt = document.createElement("option");
      opt.value = year;
      opt.textContent = year;
      yearSelect.appendChild(opt);
    }
    yearSelect.value = year;
  }
  const sidebarTitle = document.getElementById("sidebarDivisionTitle");
  if (sidebarTitle) {
    sidebarTitle.textContent = `Sai Olampiya ${year} · ${currentDivision === "women" ? "Women" : "Men"}`;
  }
}

function getActiveSports(division = currentDivision) {
  const ids = DIVISION_CONFIG[division]?.sportIds || DIVISION_CONFIG.men.sportIds;
  return ids.map(id => ALL_SPORTS_CATALOG.find(item => item.id === id)).filter(Boolean);
}

function findSportInCatalog(sportId) {
  return ALL_SPORTS_CATALOG.find(item => item.id === sportId);
}

function storageKeyFor(baseKey, division = currentDivision) {
  const prefix = DIVISION_CONFIG[division]?.prefix || "cct_";
  return prefix + baseKey;
}

const ATHLETICS_EVENTS = [
  "100m Running", "200m Running", "400m Running", "800m Running",
  "1500m Running", "Long Jump", "High Jump", "Shot Put",
  "Discus Throw", "Javelin Throw"
];

const ATHLETICS_META = {
  "100m Running": { icon: "⚡", category: "Sprint" },
  "200m Running": { icon: "💨", category: "Sprint" },
  "400m Running": { icon: "🏃", category: "Track" },
  "800m Running": { icon: "⏱️", category: "Middle" },
  "1500m Running": { icon: "🏅", category: "Distance" },
  "Long Jump": { icon: "🦘", category: "Jump" },
  "High Jump": { icon: "🪽", category: "Jump" },
  "Shot Put": { icon: "🪨", category: "Throw" },
  "Discus Throw": { icon: "🥏", category: "Throw" },
  "Javelin Throw": { icon: "🏹", category: "Throw" }
};

const GROUP_SPORT_POINTS = { champion: 10, runnerUp: 5 };
const ATHLETICS_POINTS = { first: 5, second: 3, third: 1 };
const INDOOR_EVENTS = [
  "Carrom", "Chess", "Shuttle Badminton", "Table Tennis"
];
const INDOOR_META = {
  "Carrom": { icon: "🎯", category: "Board" },
  "Chess": { icon: "♟️", category: "Board" },
  "Shuttle Badminton": { icon: "🏸", category: "Racquet" },
  "Table Tennis": { icon: "🏓", category: "Racquet" }
};
const INDOOR_POINTS = { first: 5, second: 3, third: 1 };

let currentAthleticsEvent = null;
let currentIndoorEvent = null;
let currentNotifFilter = "All";

const EVENT_GROUPS = {
  athletics: {
    label: "Athletics",
    storageKey: "cct_athletics_results",
    events: ATHLETICS_EVENTS,
    meta: ATHLETICS_META,
    points: ATHLETICS_POINTS,
    defaultIcon: "🏃",
    viewName: "athletics",
    panelId: "athleticsEvents",
    toggleId: "athleticsToggle",
    gridId: "athleticsEventsGrid",
    eventAttr: "data-athletics-event",
    titleId: "athleticsEventTitle",
    firstNameId: "athleticsFirstName",
    firstDeptId: "athleticsFirstDept",
    secondNameId: "athleticsSecondName",
    secondDeptId: "athleticsSecondDept",
    thirdNameId: "athleticsThirdName",
    thirdDeptId: "athleticsThirdDept",
    saveBtnId: "saveAthleticsResult",
    entryCardId: "athleticsEntryCard",
    saveNoteId: "athleticsSaveNote",
    currentResultsId: "athleticsCurrentResults"
  },
  indoor: {
    label: "Indoor Games",
    storageKey: "cct_indoor_results",
    events: INDOOR_EVENTS,
    meta: INDOOR_META,
    points: INDOOR_POINTS,
    defaultIcon: "🎯",
    viewName: "indoor",
    panelId: "indoorEvents",
    toggleId: "indoorToggle",
    gridId: "indoorEventsGrid",
    eventAttr: "data-indoor-event",
    titleId: "indoorEventTitle",
    firstNameId: "indoorFirstName",
    firstDeptId: "indoorFirstDept",
    secondNameId: "indoorSecondName",
    secondDeptId: "indoorSecondDept",
    thirdNameId: "indoorThirdName",
    thirdDeptId: "indoorThirdDept",
    saveBtnId: "saveIndoorResult",
    entryCardId: "indoorEntryCard",
    saveNoteId: "indoorSaveNote",
    currentResultsId: "indoorCurrentResults"
  }
};

const MATCHES = [
  { id: "qf1", title: "QUARTER FINAL 1", teams: ["CSE", "AIML"], next: "sf1" },
  { id: "qf2", title: "QUARTER FINAL 2", teams: ["ISE", "IOT"], next: "sf1" },
  { id: "qf3", title: "QUARTER FINAL 3", teams: ["ECE", "EEE"], next: "sf2" },
  { id: "qf4", title: "QUARTER FINAL 4", teams: ["MECH", "SH"], next: "sf2" },
  { id: "sf1", title: "SEMI FINAL 1", teams: null, next: "final" },
  { id: "sf2", title: "SEMI FINAL 2", teams: null, next: "final" },
  { id: "final", title: "GRAND FINAL", teams: null, next: null }
];

let currentSport = null;
// Admin authentication is verified against Supabase Auth (no client-side password).

function getAuthSession() {
  try {
    const raw = sessionStorage.getItem("cct_auth_session");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.role === "admin" || parsed.role === "student")) return parsed;
    return null;
  } catch (error) {
    return null;
  }
}

function setAuthSession(session) {
  try {
    if (session) {
      sessionStorage.setItem("cct_auth_session", JSON.stringify(session));
    } else {
      sessionStorage.removeItem("cct_auth_session");
      sessionStorage.removeItem("cct_admin_session");
    }
  } catch (error) {
    console.warn("Could not persist auth session:", error);
  }
}

let authSession = getAuthSession();
let isAdmin = authSession?.role === "admin";


function showToast(message, type = "info") {
  let toast = document.getElementById("cctToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "cctToast";
    toast.className = "cct-toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.dataset.type = type;
  toast.classList.add("visible");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove("visible"), 3200);
}

function safeRead(key, fallback) {
  if (Object.prototype.hasOwnProperty.call(remoteStore, key)) {
    const remoteVal = remoteStore[key];
    return remoteVal && typeof remoteVal === "object" ? remoteVal : fallback;
  }
  if (supabaseStoreReady) {
    return fallback;
  }
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value && typeof value === "object" ? value : fallback;
  } catch (error) {
    console.warn("Could not read saved data:", error);
    return fallback;
  }
}

function getSportResults(sportId, division = currentDivision) {
  return safeRead(storageKeyFor("results_" + sportId, division), {});
}

function saveSportResults(sportId, results, division = currentDivision) {
  return persistJsonKey(
    storageKeyFor("results_" + sportId, division),
    results,
    "Unable to save this result. Check browser storage settings."
  );
}

function getDepartments() {
  const custom = safeRead("cct_departments", {});
  return DEFAULT_DEPARTMENTS.map(base => {
    const override = custom && typeof custom[base.id] === "object" && custom[base.id] ? custom[base.id] : null;
    const name = override && typeof override.name === "string" && override.name.trim()
      ? override.name.trim()
      : base.name;
    const short = override && typeof override.short === "string" && override.short.trim()
      ? override.short.trim().slice(0, 5)
      : base.short;
    return { ...base, name, short };
  });
}

function saveDepartmentsData(map) {
  return persistJsonKey(
    "cct_departments",
    map,
    "Unable to save team names. Check browser storage settings."
  );
}

function department(id) {
  return getDepartments().find(item => item.id === id);
}

function getAllSchedules(division = currentDivision) {
  return safeRead(storageKeyFor("schedules", division), {});
}

function isValidScheduleMap(schedule) {
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) return false;
  const validIds = new Set(DEFAULT_DEPARTMENTS.map(item => item.id));
  const seen = new Set();
  for (const qfId of ["qf1", "qf2", "qf3", "qf4"]) {
    const pair = schedule[qfId];
    if (!Array.isArray(pair) || pair.length !== 2) return false;
    if (!validIds.has(pair[0]) || !validIds.has(pair[1])) return false;
    if (seen.has(pair[0]) || seen.has(pair[1]) || pair[0] === pair[1]) return false;
    seen.add(pair[0]);
    seen.add(pair[1]);
  }
  return seen.size === DEFAULT_DEPARTMENTS.length;
}

function getSportSchedule(sportId, division = currentDivision) {
  const all = getAllSchedules(division);
  const saved = sportId ? all[sportId] : null;
  return isValidScheduleMap(saved)
    ? {
        qf1: [...saved.qf1],
        qf2: [...saved.qf2],
        qf3: [...saved.qf3],
        qf4: [...saved.qf4]
      }
    : {
        qf1: [...DEFAULT_QF_PAIRINGS.qf1],
        qf2: [...DEFAULT_QF_PAIRINGS.qf2],
        qf3: [...DEFAULT_QF_PAIRINGS.qf3],
        qf4: [...DEFAULT_QF_PAIRINGS.qf4]
      };
}

function saveSchedulesMap(allSchedules, division = currentDivision) {
  return persistJsonKey(
    storageKeyFor("schedules", division),
    allSchedules,
    "Unable to save match schedule. Check browser storage settings."
  );
}

function winnerOf(match, results) {
  const result = results[match];
  if (!result || !result.team1 || !result.team2) return null;
  const s1 = Number(result.score1);
  const s2 = Number(result.score2);
  if (!Number.isFinite(s1) || !Number.isFinite(s2) || s1 === s2) return null;
  return s1 > s2 ? result.team1 : result.team2;
}

function teamsForMatch(match, results, sportId = currentSport?.id) {
  if (match.id.startsWith("qf")) {
    const schedule = getSportSchedule(sportId);
    return schedule[match.id] || match.teams;
  }
  if (match.id === "sf1") return [winnerOf("qf1", results), winnerOf("qf2", results)];
  if (match.id === "sf2") return [winnerOf("qf3", results), winnerOf("qf4", results)];
  return [winnerOf("sf1", results), winnerOf("sf2", results)];
}

function escapeText(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[char]));
}


function renderMatchCard(match, results) {
  const teams = teamsForMatch(match, results);
  const ready = teams[0] && teams[1];

  if (!ready) {
    const waitingLabel = (teamId, pendingLabel) => {
      if (!teamId) return pendingLabel;
      const deptName = department(teamId)?.name || teamId;
      return `${escapeText(deptName)} advances`;
    };

    let waiting;
    if (match.id === "sf1") {
      waiting = teams[0] || teams[1]
        ? `${waitingLabel(teams[0], "Waiting for QF1")} · ${waitingLabel(teams[1], "Waiting for QF2")}`
        : "Waiting for QF1 and QF2 winners";
    } else if (match.id === "sf2") {
      waiting = teams[0] || teams[1]
        ? `${waitingLabel(teams[0], "Waiting for QF3")} · ${waitingLabel(teams[1], "Waiting for QF4")}`
        : "Waiting for QF3 and QF4 winners";
    } else {
      waiting = teams[0] || teams[1]
        ? `${waitingLabel(teams[0], "Waiting for SF1")} · ${waitingLabel(teams[1], "Waiting for SF2")}`
        : "Waiting for Semi Final winners";
    }

    return `<article class="match-card waiting-card">
      <b>${match.title}</b>
      <span>${waiting}</span>
    </article>`;
  }

  const saved = results[match.id];

  const savedMatchesCurrentTeams =
    saved &&
    saved.team1 === teams[0] &&
    saved.team2 === teams[1];

  const score1 = savedMatchesCurrentTeams ? saved.score1 : "";
  const score2 = savedMatchesCurrentTeams ? saved.score2 : "";

  const winner = savedMatchesCurrentTeams
    ? winnerOf(match.id, results)
    : null;

  function teamLine(teamId, number, score) {
    const dept = department(teamId);
    const stateClass = winner ? (winner === teamId ? " winner" : " loser") : "";

    return `<div class="match-team${stateClass}">
      <span class="vb-logo" style="background:${dept ? dept.color : "#475569"}">
        ${escapeText(dept ? dept.short : teamId)}
      </span>

      <span class="team-name">
        ${escapeText(dept ? dept.name : teamId)}
      </span>

      <input
        class="team-score"
        type="number"
        min="0"
        step="1"
        inputmode="numeric"
        data-score="${number}"
        value="${score}"
        placeholder="${isAdmin ? "0" : "—"}"
        autocomplete="off"
        ${!isAdmin ? 'readonly tabindex="-1" aria-readonly="true"' : ""}
      >
    </div>`;
  }

  return `<article class="match-card" data-match="${match.id}" data-team1="${escapeText(teams[0])}" data-team2="${escapeText(teams[1])}">

    <div class="match-title">
      <span>${match.title}</span>
      <span>${winner ? "✓ COMPLETE" : (isAdmin ? "LIVE ENTRY" : "UPCOMING")}</span>
    </div>

    ${teamLine(teams[0], 1, score1)}
    ${teamLine(teams[1], 2, score2)}

    ${isAdmin ? `<button
      type="button"
      class="save-result"
      data-save-match="${match.id}"
    >
      ${winner ? "Update Result" : "Save Result"}
    </button>` : ""}

    <div class="match-status">
      ${winner
        ? "Winner: " + escapeText(department(winner)?.name || winner) + (isAdmin ? " · Advances automatically" : "")
        : (isAdmin ? "Enter both scores and click Save Result" : "Result pending · View only")}
    </div>

  </article>`;
}

function renderTournamentModeBanner() {
  const banner = document.getElementById("tournamentModeBanner");
  if (!banner) return;

  banner.classList.toggle("is-admin", isAdmin);
  if (isAdmin) {
    const schedulePanel = document.getElementById("tournamentScheduleEditor");
    const isScheduleOpen = schedulePanel && !schedulePanel.hidden;
    banner.innerHTML = `<span><strong>Admin Mode active:</strong> Enter scores and click <strong>Save Result</strong>, or customize the Quarter Final opponent schedule.</span><div class="tournament-banner-actions"><button type="button" class="tournament-secondary-btn" id="toggleTournamentSchedule">${isScheduleOpen ? "Hide Match Schedule" : "📅 Edit Match Schedule"}</button></div>`;
  } else {
    const studentLabel = authSession?.studentName ? `Signed in as ${escapeText(authSession.studentName)}` : "Student View";
    banner.innerHTML = `<span><strong>🎓 ${studentLabel} (View Only):</strong> You can view all scores and winners. Score editing is restricted to Admin.</span>`;
  }
}

function renderTournament() {
  if (!currentSport) return;

  renderTournamentModeBanner();

  const results = getSportResults(currentSport.id);
  const qf = document.getElementById("quarterFinals");
  const sf = document.getElementById("semiFinals");
  const final = document.getElementById("finalMatch");

  if (!qf || !sf || !final) return;

  const draftScores = {};
  document.querySelectorAll("#tournamentView .match-card[data-match]").forEach(card => {
    const id = card.dataset.match;
    const t1 = card.dataset.team1 || "";
    const t2 = card.dataset.team2 || "";
    const s1 = card.querySelector('[data-score="1"]')?.value ?? "";
    const s2 = card.querySelector('[data-score="2"]')?.value ?? "";
    if (s1 !== "" || s2 !== "") {
      draftScores[`${id}:${t1}:${t2}`] = [s1, s2];
    }
  });

  qf.innerHTML = MATCHES.slice(0, 4).map(match => renderMatchCard(match, results)).join("");
  sf.innerHTML = MATCHES.slice(4, 6).map(match => renderMatchCard(match, results)).join("");
  final.innerHTML = renderMatchCard(MATCHES[6], results);

  document.querySelectorAll("#tournamentView .match-card[data-match]").forEach(card => {
    const id = card.dataset.match;
    if (results[id]) return;
    const key = `${id}:${card.dataset.team1 || ""}:${card.dataset.team2 || ""}`;
    const draft = draftScores[key];
    if (!draft) return;
    const input1 = card.querySelector('[data-score="1"]');
    const input2 = card.querySelector('[data-score="2"]');
    if (input1 && input1.value === "") input1.value = draft[0];
    if (input2 && input2.value === "") input2.value = draft[1];
  });

  const champion = winnerOf("final", results);
  const finalResult = results.final;

  const runnerUp = champion && finalResult
    ? (finalResult.team1 === champion ? finalResult.team2 : finalResult.team1)
    : null;

  document.getElementById("championName").textContent = champion ? (department(champion)?.name || champion) : "To be decided";
  document.getElementById("championNote").textContent = champion ? "Congratulations! Tournament champion." : "Win the grand final to claim the title.";
  document.getElementById("runnerUpName").textContent = runnerUp ? (department(runnerUp)?.name || runnerUp) : "To be decided";
  document.getElementById("runnerUpNote").textContent = runnerUp ? "Grand finalist and tournament runner-up." : "Finalist who finishes second.";

  const eliminated = [];

  ["qf1", "qf2", "qf3", "qf4", "sf1", "sf2"].forEach(id => {
    const result = results[id];
    const winner = winnerOf(id, results);

    if (result && winner) {
      const loser = result.team1 === winner ? result.team2 : result.team1;
      if (loser && !eliminated.includes(loser)) eliminated.push(loser);
    }
  });

  document.getElementById("eliminatedTeams").innerHTML = eliminated.length
    ? eliminated.map(id => `<span class="eliminated-chip">${escapeText(department(id)?.name || id)}</span>`).join("")
    : '<span class="muted">No teams eliminated yet.</span>';

  requestAnimationFrame(drawTournamentConnections);
}

function saveMatch(matchId) {
  if (!isAdmin) {
    showToast("Please log in as admin to enter match results.", "warning");
    return;
  }

  const card = document.querySelector(`[data-match="${matchId}"]`);
  if (!card || !currentSport) return;

  const match = MATCHES.find(item => item.id === matchId);
  if (!match) {
    showToast("This match could not be found. Please reopen the sport.", "error");
    return;
  }

  const results = getSportResults(currentSport.id);
  const teams = teamsForMatch(match, results);

  if (!teams[0] || !teams[1]) {
    showToast("Complete the previous round first.", "warning");
    return;
  }

  const first = card.querySelector('[data-score="1"]');
  const second = card.querySelector('[data-score="2"]');

  if (!first || !second || first.value.trim() === "" || second.value.trim() === "") {
    showToast("Please enter scores for both teams.", "warning");
    return;
  }

  const score1 = Number(first.value);
  const score2 = Number(second.value);

  if (!Number.isInteger(score1) || !Number.isInteger(score2) || score1 < 0 || score2 < 0) {
    showToast("Scores must be non-negative whole numbers.", "warning");
    return;
  }

  if (score1 === score2) {
    showToast("A knockout match cannot end in a tie. Enter the deciding scores.", "warning");
    return;
  }

  // If an earlier match is changed, remove every result that depended on it.
  // This prevents an old semi-final/final winner from advancing incorrectly.
  const descendants = {
    qf1: ["sf1", "final"],
    qf2: ["sf1", "final"],
    qf3: ["sf2", "final"],
    qf4: ["sf2", "final"],
    sf1: ["final"],
    sf2: ["final"],
    final: []
  };

  (descendants[matchId] || []).forEach(id => delete results[id]);

  // Save the exact teams currently displayed in this match and their scores.
  results[matchId] = {
    team1: teams[0],
    team2: teams[1],
    score1,
    score2
  };

  if (saveSportResults(currentSport.id, results)) {
    renderTournament();
    renderResults();
    renderLeaderboard();
    renderAdminStats();
    showToast("Match result saved successfully.", "success");
  }
}

function showView(name) {
  if (name === "admin" && !isAdmin) {
    showToast("Admin access is restricted. Please sign in with the admin password.", "warning");
    openAuthModal("admin", Boolean(authSession));
    return;
  }

  document.querySelectorAll(".view").forEach(view => view.classList.remove("active-view"));

  const view = document.getElementById(name + "View");
  if (view) view.classList.add("active-view");

  const titles = {
    overview: "Overview",
    departments: "Departments",
    sports: "Sports & Events",
    results: "Results",
    leaderboard: "Leaderboard",
    notifications: "Notification Centre",
    admin: "Admin Dashboard",
    athletics: "Athletics Results",
    indoor: "Indoor Games Results",
    tournament: currentSport ? currentSport.name : "Tournament"
  };

  document.getElementById("pageTitle").textContent = titles[name] || "Campus Championship Tracker";

  document.querySelectorAll(".nav-link").forEach(link =>
    link.classList.toggle("active", link.dataset.view === name)
  );

  document.getElementById("sidebar").classList.remove("open");
}

function sportImgFallbackAttr(sport) {
  return sport.fallbackImage
    ? ` onerror="if(!this.dataset.fb){this.dataset.fb='1';this.src='${sport.fallbackImage}';}"`
    : "";
}

function openSport(sportId) {
  const sport = getActiveSports().find(item => item.id === sportId);
  if (!sport) return;

  currentSport = sport;

  document.getElementById("tournamentTitle").innerHTML = `<img class="title-sport-thumb" src="${sport.image}" alt=""${sportImgFallbackAttr(sport)}><span>${escapeText(sport.name)}</span>`;
  const schedulePanel = document.getElementById("tournamentScheduleEditor");
  if (schedulePanel) {
    schedulePanel.hidden = true;
    schedulePanel.innerHTML = "";
  }

  showView("tournament");
  renderTournament();
}

function renderSportCards() {
  const activeSports = getActiveSports();
  const cardHTML = activeSports.map(sport => `<button class="sport-card sport-photo-card" data-sport="${sport.id}">
    <img class="sport-card-bg" src="${sport.image}" alt="${escapeText(sport.name)}"${sportImgFallbackAttr(sport)}>
    <div class="sport-card-overlay">
      <h3>${sport.name}</h3>
      <p>${sport.desc}</p>
      <span class="sport-arrow">↗</span>
    </div>
  </button>`).join("");

  document.getElementById("allSports").innerHTML = cardHTML;

  document.getElementById("featuredSports").innerHTML = cardHTML + `
    <button class="sport-card athletics-sport-card" data-athletics-card>
      <span class="sport-emoji">🏃</span><h3>Athletics</h3>
      <p>Track &amp; field events</p><span class="sport-arrow">↗</span>
    </button>
    <button class="sport-card athletics-sport-card indoor-sport-card" data-indoor-card>
      <span class="sport-emoji">🎯</span><h3>Indoor Games</h3>
      <p>Carrom, Chess, Badminton &amp; Table Tennis</p><span class="sport-arrow">↗</span>
    </button>`;
}

function renderDepartments() {
  const departments = getDepartments();
  document.getElementById("departmentGrid").innerHTML = departments.map(dept =>
    `<article class="department-card">
      <span class="dept-logo" style="background:${dept.color}">${escapeText(dept.short)}</span>
      <div><b>${escapeText(dept.name)}</b><small>${escapeText(dept.id)} · Participating team</small></div>
    </article>`
  ).join("");
  const editBtn = document.getElementById("editDepartmentsBtn");
  if (editBtn) editBtn.hidden = !isAdmin;
}

function renderResults() {
  const groupRows = [];
  const activeSports = getActiveSports();

  activeSports.forEach(sport => {
    const results = getSportResults(sport.id);
    const finalResult = results.final;
    const champion = winnerOf("final", results);

    if (finalResult && champion) {
      const runnerUp = finalResult.team1 === champion ? finalResult.team2 : finalResult.team1;
      const winnerScore = finalResult.team1 === champion ? finalResult.score1 : finalResult.score2;
      const runnerScore = finalResult.team1 === champion ? finalResult.score2 : finalResult.score1;
      const winnerName = department(champion)?.name || champion;
      const runnerName = runnerUp ? (department(runnerUp)?.name || runnerUp) : "—";

      groupRows.push(`<article class="result-row result-podium-card">
        <div class="result-main">
          <b>${escapeText(sport.emoji + " " + sport.name)}</b>
          <div class="result-places-list">
            <span class="result-place-badge is-winner">🏆 Winner: <strong>${escapeText(winnerName)}</strong> (+${GROUP_SPORT_POINTS.champion} pts)</span>
            <span class="result-place-badge is-runner">🥈 Runner-Up: <strong>${escapeText(runnerName)}</strong> (+${GROUP_SPORT_POINTS.runnerUp} pts)</span>
          </div>
        </div>
        <span class="result-final-score">Final: ${winnerScore} – ${runnerScore}</span>
      </article>`);
    }
  });

  function buildEventGroupResultRows(groupKey, badgeLabel) {
    const cfg = EVENT_GROUPS[groupKey];
    const groupResults = getGroupResults(groupKey);
    const rows = [];

    cfg.events.forEach(eventName => {
      const result = groupResults[eventName];
      if (!result) return;

      const places = [
        ["🥇 1st Place", result.first, cfg.points.first],
        ["🥈 2nd Place", result.second, cfg.points.second],
        ["🥉 3rd Place", result.third, cfg.points.third]
      ];

      const placesHTML = places.map(([label, item, points]) => {
        if (!item) {
          return `<div class="result-athletics-slot is-empty"><span>${label}</span><small>Not entered</small></div>`;
        }
        const deptName = department(item.department)?.name || item.department;
        return `<div class="result-athletics-slot">
          <span>${label}</span>
          <strong>${escapeText(item.student)} (${escapeText(deptName)})</strong>
          <em>+${points} pts</em>
        </div>`;
      }).join("");

      const totalPts = places.reduce((sum, [, item, points]) => sum + (item ? points : 0), 0);

      rows.push(`<article class="result-row result-athletics-card">
        <div class="result-athletics-head">
          <b>${badgeLabel} · ${escapeText(eventName)}</b>
          <strong>${totalPts} pts awarded</strong>
        </div>
        <div class="result-athletics-places">${placesHTML}</div>
      </article>`);
    });

    return rows;
  }

  const athleticsRows = buildEventGroupResultRows("athletics", "🏃 Athletics");
  const indoorRows = buildEventGroupResultRows("indoor", "🎯 Indoor Games");

  const sections = [];
  if (groupRows.length) {
    sections.push(`<div class="results-section"><h3 class="results-group-heading">Group Sports — Winners &amp; Runners-Up</h3><div class="results-list">${groupRows.join("")}</div></div>`);
  }
  if (athleticsRows.length) {
    sections.push(`<div class="results-section"><h3 class="results-group-heading">Athletics — Top 3 Places</h3><div class="results-list">${athleticsRows.join("")}</div></div>`);
  }
  if (indoorRows.length) {
    sections.push(`<div class="results-section"><h3 class="results-group-heading">Indoor Games — Top 3 Places</h3><div class="results-list">${indoorRows.join("")}</div></div>`);
  }

  document.getElementById("resultsList").innerHTML = sections.length
    ? sections.join("")
    : '<p class="muted">No group sport champions, athletics, or indoor games results have been saved yet.</p>';
}

function computeDivisionScores(division) {
  const departments = getDepartments();
  const scores = Object.fromEntries(departments.map(dept => [dept.id, 0]));

  getActiveSports(division).forEach(sport => {
    const results = getSportResults(sport.id, division);
    const champion = winnerOf("final", results);
    const finalResult = results.final;

    if (champion && scores[champion] !== undefined) {
      scores[champion] += GROUP_SPORT_POINTS.champion;

      const runner = finalResult.team1 === champion
        ? finalResult.team2
        : finalResult.team1;

      if (runner && scores[runner] !== undefined) scores[runner] += GROUP_SPORT_POINTS.runnerUp;
    }
  });

  ["athletics", "indoor"].forEach(groupKey => {
    const pts = EVENT_GROUPS[groupKey].points;
    Object.values(getGroupResults(groupKey, division)).forEach(result => {
      if (result.first && scores[result.first.department] !== undefined)
        scores[result.first.department] += pts.first;

      if (result.second && scores[result.second.department] !== undefined)
        scores[result.second.department] += pts.second;

      if (result.third && scores[result.third.department] !== undefined)
        scores[result.third.department] += pts.third;
    });
  });

  return scores;
}

function getDivisionProgress(division = currentDivision) {
  const activeSports = getActiveSports(division);
  const completedSports = activeSports.filter(sport =>
    Boolean(winnerOf("final", getSportResults(sport.id, division)))
  ).length;
  const athleticsResults = getGroupResults("athletics", division);
  const completedAthletics = ATHLETICS_EVENTS.filter(ev => Boolean(athleticsResults[ev])).length;
  const indoorResults = getGroupResults("indoor", division);
  const completedIndoor = INDOOR_EVENTS.filter(ev => Boolean(indoorResults[ev])).length;

  const totalSports = activeSports.length;
  const totalAthletics = ATHLETICS_EVENTS.length;
  const totalIndoor = INDOOR_EVENTS.length;
  const total = totalSports + totalAthletics + totalIndoor;
  const done = completedSports + completedAthletics + completedIndoor;

  return {
    done,
    total,
    complete: total > 0 && done === total,
    completedSports,
    totalSports,
    completedAthletics,
    totalAthletics,
    completedIndoor,
    totalIndoor
  };
}

function getScopeProgress(scope) {
  if (scope === "overall") {
    const men = getDivisionProgress("men");
    const women = getDivisionProgress("women");
    return {
      done: men.done + women.done,
      total: men.total + women.total,
      complete: men.complete && women.complete,
      completedSports: men.completedSports + women.completedSports,
      totalSports: men.totalSports + women.totalSports,
      completedAthletics: men.completedAthletics + women.completedAthletics,
      totalAthletics: men.totalAthletics + women.totalAthletics,
      completedIndoor: men.completedIndoor + women.completedIndoor,
      totalIndoor: men.totalIndoor + women.totalIndoor
    };
  }
  return getDivisionProgress(scope === "women" ? "women" : "men");
}

function getScoresForScope(scope) {
  const departments = getDepartments();
  if (scope === "overall") {
    const menScores = computeDivisionScores("men");
    const womenScores = computeDivisionScores("women");
    return Object.fromEntries(
      departments.map(dept => [dept.id, (menScores[dept.id] || 0) + (womenScores[dept.id] || 0)])
    );
  }
  return computeDivisionScores(scope === "women" ? "women" : "men");
}

function buildChampionBannerHTML(scope, scores, progress) {
  const departments = getDepartments();
  const activeYear = getActiveYear();
  const scopeTitle = scope === "overall"
    ? "Overall Championship (Men & Women)"
    : (scope === "women" ? "Women's Division" : "Men's Division");

  const maxScore = Math.max(0, ...departments.map(dept => scores[dept.id] || 0));
  const topTeams = departments.filter(dept => (scores[dept.id] || 0) === maxScore);

  if (progress.complete && maxScore > 0 && topTeams.length) {
    const names = topTeams.map(team => escapeText(team.name)).join(" & ");
    const titleLabel = topTeams.length > 1
      ? `Congratulations! ${names} — Joint Champions of Sairam!`
      : `Congratulations! ${names} — Champions of Sairam!`;

    return `
      <div class="sairam-champion-banner" role="status" aria-live="polite">
        <div class="sairam-champ-icon" aria-hidden="true">🏆</div>
        <div class="sairam-champ-copy">
          <span class="sairam-champ-eyebrow">SAI OLAMPIYA ${escapeText(activeYear)} · OFFICIAL CHAMPION DECLARATION</span>
          <h3>${titleLabel}</h3>
          <p>${escapeText(scopeTitle)} Champions with <strong>${maxScore} points</strong> across all ${progress.total} completed events.</p>
        </div>
      </div>
    `;
  }

  return "";
}

function renderChampionAnnouncements() {
  const activeYear = getActiveYear();
  const lbBanner = document.getElementById("leaderboardChampionBanner");
  if (lbBanner) {
    const lbScores = getScoresForScope(leaderboardScope);
    const lbProgress = getScopeProgress(leaderboardScope);
    const champHTML = buildChampionBannerHTML(leaderboardScope, lbScores, lbProgress);

    if (champHTML) {
      lbBanner.innerHTML = champHTML;
    } else {
      const scopeLabel = leaderboardScope === "overall"
        ? "Combined Overall"
        : (leaderboardScope === "women" ? "Women's Division" : "Men's Division");
      lbBanner.innerHTML = `
        <div class="sairam-progress-banner">
          <div>
            <strong>Sai Olampiya ${escapeText(activeYear)} (${escapeText(scopeLabel)}):</strong>
            Champions of Sairam will be declared once all events are completed (${lbProgress.completedSports}/${lbProgress.totalSports} Group Sports · ${lbProgress.completedAthletics}/${lbProgress.totalAthletics} Athletics · ${lbProgress.completedIndoor}/${lbProgress.totalIndoor} Indoor).
          </div>
          <span class="sairam-progress-pill">${lbProgress.done} / ${lbProgress.total} Completed</span>
        </div>
      `;
    }
  }

  const overviewBanner = document.getElementById("overviewChampionBanner");
  if (overviewBanner) {
    const divScores = getScoresForScope(currentDivision);
    const divProgress = getScopeProgress(currentDivision);
    const overviewHTML = buildChampionBannerHTML(currentDivision, divScores, divProgress);
    overviewBanner.innerHTML = overviewHTML;
    overviewBanner.hidden = !overviewHTML;
  }
}

function getAvailablePastYears() {
  const activeYearNum = Number(getActiveYear()) || 2026;
  const maxYear = Math.max(activeYearNum, 2025);
  const years = new Set();
  for (let y = 2023; y <= maxYear; y++) {
    years.add(String(y));
  }
  Object.keys(getPastChampionsMap()).forEach(y => {
    if (/^\d{4}$/.test(y) && Number(y) >= 2023) years.add(y);
  });
  return [...years].sort((a, b) => Number(a) - Number(b));
}

function renderPastChampions() {
  const select = document.getElementById("pastChampionYearSelect");
  const display = document.getElementById("pastChampionDisplay");
  const editBtn = document.getElementById("togglePastEditBtn");
  const form = document.getElementById("pastChampionForm");
  if (!select || !display) return;

  const years = getAvailablePastYears();
  if (!years.includes(selectedPastYear)) {
    selectedPastYear = years[0] || "2023";
  }

  select.innerHTML = years.map(y =>
    `<option value="${escapeText(y)}" ${y === selectedPastYear ? "selected" : ""}>Sai Olampiya ${escapeText(y)}</option>`
  ).join("");
  select.value = selectedPastYear;

  if (editBtn) editBtn.hidden = !isAdmin;
  if (form && !isAdmin) form.hidden = true;

  const record = getPastChampionsMap()[selectedPastYear];
  if (record && record.overallChampion) {
    display.innerHTML = `
      <div class="past-champion-banner">
        <div class="past-champ-top">
          <span class="past-champ-year-pill">🏆 SAI OLAMPIYA ${escapeText(selectedPastYear)}</span>
        </div>
        <h4 class="past-champ-headline">Congratulations! ${escapeText(record.overallChampion)} — Champions of Sairam (${escapeText(selectedPastYear)})</h4>
        <div class="past-champ-grid">
          <div class="past-champ-stat"><small>Overall Runner-Up</small><strong>${escapeText(record.runnerUp || "—")}</strong></div>
          <div class="past-champ-stat"><small>👨 Men's Champion</small><strong>${escapeText(record.menChampion || "—")}</strong></div>
          <div class="past-champ-stat"><small>👩 Women's Champion</small><strong>${escapeText(record.womenChampion || "—")}</strong></div>
        </div>
        ${record.notes ? `<p class="past-champ-notes">${escapeText(record.notes)}</p>` : ""}
      </div>
    `;
  } else {
    display.innerHTML = `
      <div class="past-champion-empty">
        No champions record has been saved for <strong>Sai Olampiya ${escapeText(selectedPastYear)}</strong> yet.${isAdmin ? ' Click <strong>✎ Edit Year</strong> above to add the winners.' : ""}
      </div>
    `;
  }
}

function openPastChampionEditor() {
  if (!isAdmin) return showToast("Please log in as admin to edit past champions.", "warning");
  const form = document.getElementById("pastChampionForm");
  if (!form) return;

  const record = getPastChampionsMap()[selectedPastYear] || {};
  document.getElementById("pastEditYearLabel").textContent = selectedPastYear;
  document.getElementById("pastOverallInput").value = record.overallChampion || "";
  document.getElementById("pastRunnerInput").value = record.runnerUp || "";
  document.getElementById("pastMenInput").value = record.menChampion || "";
  document.getElementById("pastWomenInput").value = record.womenChampion || "";
  document.getElementById("pastNotesInput").value = record.notes || "";

  form.hidden = false;
  document.getElementById("pastOverallInput")?.focus();
}

function fillPastFormFromCurrentStandings() {
  if (!isAdmin) return;
  const departments = getDepartments();
  const topNamesFor = scope => {
    const scores = getScoresForScope(scope);
    const ranked = [...departments].sort((a, b) => (scores[b.id] || 0) - (scores[a.id] || 0));
    const max = scores[ranked[0]?.id] || 0;
    if (max <= 0) return { first: "", second: "", pts: 0 };
    const winners = ranked.filter(d => (scores[d.id] || 0) === max).map(d => d.name).join(" & ");
    const runner = ranked.find(d => (scores[d.id] || 0) < max);
    return { first: winners, second: runner ? runner.name : "", pts: max };
  };

  const overall = topNamesFor("overall");
  const men = topNamesFor("men");
  const women = topNamesFor("women");

  document.getElementById("pastOverallInput").value = overall.first;
  document.getElementById("pastRunnerInput").value = overall.second;
  document.getElementById("pastMenInput").value = men.first;
  document.getElementById("pastWomenInput").value = women.first;
  document.getElementById("pastNotesInput").value = overall.pts
    ? `Combined Overall Points: ${overall.pts} pts (Men's: ${men.pts} pts, Women's: ${women.pts} pts)`
    : "";
  showToast("Filled from current standings. Click Save Year Record to store.", "info");
}

function savePastChampionRecord(event) {
  event.preventDefault();
  if (!isAdmin) return showToast("Admin login is required.", "warning");

  const overallChampion = document.getElementById("pastOverallInput")?.value.trim() || "";
  const runnerUp = document.getElementById("pastRunnerInput")?.value.trim() || "";
  const menChampion = document.getElementById("pastMenInput")?.value.trim() || "";
  const womenChampion = document.getElementById("pastWomenInput")?.value.trim() || "";
  const notes = document.getElementById("pastNotesInput")?.value.trim() || "";

  if (!overallChampion) {
    showToast("Please enter the Overall Champion team name.", "warning");
    return;
  }

  const map = getPastChampionsMap();
  map[selectedPastYear] = {
    overallChampion,
    runnerUp,
    menChampion,
    womenChampion,
    notes,
    updatedAt: new Date().toISOString()
  };

  if (savePastChampionsMap(map)) {
    document.getElementById("pastChampionForm").hidden = true;
    renderPastChampions();
    showToast(`Saved Sai Olampiya ${selectedPastYear} champions record.`, "success");
  }
}

function renderLeaderboard() {
  const departments = getDepartments();
  const scores = getScoresForScope(leaderboardScope);
  const progress = getScopeProgress(leaderboardScope);
  const maxScore = Math.max(0, ...departments.map(dept => scores[dept.id] || 0));

  document.querySelectorAll("#leaderboardScopeBar [data-lb-scope]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.lbScope === leaderboardScope);
  });

  renderChampionAnnouncements();

  const ranked = [...departments].sort((a, b) =>
    scores[b.id] - scores[a.id] || a.name.localeCompare(b.name)
  );

  document.getElementById("leaderboardList").innerHTML = ranked.map((dept, index) => {
    const isChamp = progress.complete && maxScore > 0 && scores[dept.id] === maxScore;
    return `<article class="leader-row${isChamp ? " is-champion" : ""}">
      <div><span class="leader-rank">${isChamp ? "🏆" : "#" + (index + 1)}</span><b>${escapeText(dept.name)}</b></div>
      <strong>${scores[dept.id]} pts</strong>
    </article>`;
  }).join("");
}

function drawTournamentConnections() {
  const bracket = document.querySelector("#tournamentView .bracket-grid");
  if (!bracket) return;

  const old = bracket.querySelector(".bracket-connectors");
  if (old) old.remove();

  if (window.innerWidth <= 700) return;

  const qf = document.getElementById("quarterFinals");
  const sf = document.getElementById("semiFinals");
  const final = document.getElementById("finalMatch");

  if (!qf || !sf || !final) return;

  const box = bracket.getBoundingClientRect();
  const width = bracket.scrollWidth;
  const height = bracket.scrollHeight;
  const ns = "http://www.w3.org/2000/svg";

  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "bracket-connectors");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", width);
  svg.setAttribute("height", height);

  const edge = (el, side) => {
    const r = el.getBoundingClientRect();

    return {
      x: (side === "right" ? r.right : r.left) - box.left + bracket.scrollLeft,
      y: r.top - box.top + bracket.scrollTop + r.height / 2
    };
  };

  const path = (a, b) => {
    const mid = a.x + Math.max(8, (b.x - a.x) / 2);
    const p = document.createElementNS(ns, "path");

    p.setAttribute("d", `M ${a.x} ${a.y} H ${mid} V ${b.y} H ${b.x}`);
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "#00c9ff");
    p.setAttribute("stroke-width", "3");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    p.setAttribute("filter", "drop-shadow(0 0 4px #00bfff)");

    svg.appendChild(p);
  };

  const q = [...qf.querySelectorAll(".match-card")];
  const s = [...sf.querySelectorAll(".match-card")];
  const f = final.querySelector(".match-card");

  if (q.length === 4 && s.length === 2) {
    path(edge(q[0], "right"), edge(s[0], "left"));
    path(edge(q[1], "right"), edge(s[0], "left"));
    path(edge(q[2], "right"), edge(s[1], "left"));
    path(edge(q[3], "right"), edge(s[1], "left"));
  }

  if (s.length === 2 && f) {
    path(edge(s[0], "right"), edge(f, "left"));
    path(edge(s[1], "right"), edge(f, "left"));
  }

  bracket.prepend(svg);
}

function getCurrentGroupEvent(groupKey) {
  return groupKey === "indoor" ? currentIndoorEvent : currentAthleticsEvent;
}

function setCurrentGroupEvent(groupKey, eventName) {
  if (groupKey === "indoor") {
    currentIndoorEvent = eventName;
  } else {
    currentAthleticsEvent = eventName;
  }
}

function groupStorageKey(groupKey, division = currentDivision) {
  const baseKey = groupKey === "indoor" ? "indoor_results" : "athletics_results";
  return storageKeyFor(baseKey, division);
}

function getGroupResults(groupKey, division = currentDivision) {
  return safeRead(groupStorageKey(groupKey, division), {});
}

function saveGroupResults(groupKey, results, division = currentDivision) {
  const cfg = EVENT_GROUPS[groupKey];
  return persistJsonKey(
    groupStorageKey(groupKey, division),
    results,
    `Unable to save ${cfg.label} results. Check browser storage settings.`
  );
}

function getAthleticsResults() {
  return getGroupResults("athletics");
}

function getIndoorResults() {
  return getGroupResults("indoor");
}

function saveAthleticsResults(results) {
  return saveGroupResults("athletics", results);
}

function saveIndoorResults(results) {
  return saveGroupResults("indoor", results);
}

function setGroupExpanded(groupKey, expanded) {
  const cfg = EVENT_GROUPS[groupKey];
  const panel = document.getElementById(cfg.panelId);
  const toggle = document.getElementById(cfg.toggleId);
  if (!panel || !toggle) return;

  panel.hidden = !expanded;
  toggle.setAttribute("aria-expanded", String(expanded));
  const arrow = toggle.querySelector(".toggle-arrow");
  if (arrow) arrow.textContent = expanded ? "−" : "＋";

  if (expanded) renderGroupEventCards(groupKey);
}

function setAthleticsExpanded(expanded) {
  setGroupExpanded("athletics", expanded);
}

function setIndoorExpanded(expanded) {
  setGroupExpanded("indoor", expanded);
}

function renderGroupEventCards(groupKey) {
  const cfg = EVENT_GROUPS[groupKey];
  const grid = document.getElementById(cfg.gridId);
  if (!grid) return;

  const savedResults = getGroupResults(groupKey);
  grid.innerHTML = cfg.events.map(eventName => {
    const meta = cfg.meta[eventName] || { icon: cfg.defaultIcon, category: "Event" };
    const saved = Boolean(savedResults[eventName]);
    return `
      <button type="button" class="athletics-event-card${saved ? " has-result" : ""}" ${cfg.eventAttr}="${escapeText(eventName)}">
        <div class="athletics-event-top">
          <span class="athletics-event-icon">${meta.icon}</span>
          <span class="athletics-event-cat">${escapeText(meta.category)}</span>
        </div>
        <strong>${escapeText(eventName)}</strong>
        <span class="athletics-event-status">${saved ? "✓ Results saved" : (isAdmin ? "View / Enter →" : "View results →")}</span>
      </button>
    `;
  }).join("");
}

function renderGroupDepartmentOptions(groupKey) {
  const cfg = EVENT_GROUPS[groupKey];
  const departments = getDepartments();
  [cfg.firstDeptId, cfg.secondDeptId, cfg.thirdDeptId].forEach(id => {
    const select = document.getElementById(id);
    if (!select) return;
    const previous = select.value;
    select.innerHTML = '<option value="">Select department</option>' + departments.map(dept =>
      `<option value="${dept.id}">${escapeText(dept.name)}</option>`
    ).join("");
    if (previous) select.value = previous;
  });
}

function openGroupEvent(groupKey, eventName) {
  const cfg = EVENT_GROUPS[groupKey];
  if (!cfg.events.includes(eventName)) return;

  setCurrentGroupEvent(groupKey, eventName);
  renderGroupDepartmentOptions(groupKey);

  document.getElementById(cfg.titleId).textContent = eventName;

  const result = getGroupResults(groupKey)[eventName] || {};

  const fields = [
    [cfg.firstNameId, cfg.firstDeptId, result.first],
    [cfg.secondNameId, cfg.secondDeptId, result.second],
    [cfg.thirdNameId, cfg.thirdDeptId, result.third]
  ];

  fields.forEach(([nameId, deptId, value]) => {
    const nameInput = document.getElementById(nameId);
    const deptSelect = document.getElementById(deptId);
    if (!nameInput || !deptSelect) return;

    nameInput.value = value ? value.student : "";
    deptSelect.value = value ? value.department : "";

    // Allow editing only in Admin Mode.
    nameInput.disabled = !isAdmin;
    deptSelect.disabled = !isAdmin;
  });

  const saveButton = document.getElementById(cfg.saveBtnId);
  if (saveButton) {
    saveButton.hidden = !isAdmin;
    saveButton.disabled = !isAdmin;
  }

  const entryCard = document.getElementById(cfg.entryCardId);
  if (entryCard) entryCard.hidden = !isAdmin;

  const saveNote = document.getElementById(cfg.saveNoteId);
  if (saveNote) {
    saveNote.textContent = "Saved results can be updated later by entering the new positions.";
  }

  renderGroupCurrentResult(groupKey);
  showView(cfg.viewName);
}

function renderGroupCurrentResult(groupKey) {
  const cfg = EVENT_GROUPS[groupKey];
  const eventName = getCurrentGroupEvent(groupKey);
  const target = document.getElementById(cfg.currentResultsId);
  if (!target || !eventName) return;

  const result = getGroupResults(groupKey)[eventName];

  if (!result) {
    target.innerHTML = '<p class="muted">No results saved for this event yet.</p>';
    return;
  }

  const places = [
    ["🥇 First Place", result.first, cfg.points.first],
    ["🥈 Second Place", result.second, cfg.points.second],
    ["🥉 Third Place", result.third, cfg.points.third]
  ];

  target.innerHTML = places.filter(item => item[1]).map(([label, item, points]) =>
    `<div class="athletics-result-item">
      <b>${label}</b>
      <span>${escapeText(item.student)} · ${escapeText(department(item.department)?.name || item.department)}</span>
      <strong>+${points} pts</strong>
    </div>`
  ).join("");
}

function saveGroupResult(groupKey) {
  const cfg = EVENT_GROUPS[groupKey];
  if (!isAdmin) {
    showToast("Please log in as admin first.", "warning");
    return;
  }

  const eventName = getCurrentGroupEvent(groupKey);
  if (!eventName) {
    showToast(`Please select a ${cfg.label} event.`, "warning");
    return;
  }

  const entries = [
    { key: "first", nameId: cfg.firstNameId, deptId: cfg.firstDeptId },
    { key: "second", nameId: cfg.secondNameId, deptId: cfg.secondDeptId },
    { key: "third", nameId: cfg.thirdNameId, deptId: cfg.thirdDeptId }
  ];

  const result = {};
  let hasAtLeastOne = false;

  for (const entry of entries) {
    const student = document.getElementById(entry.nameId).value.trim();
    const dept = document.getElementById(entry.deptId).value;

    if (student || dept) {
      if (!student || !dept) {
        showToast("Enter both student name and department for each position you use.", "warning");
        return;
      }

      result[entry.key] = { student, department: dept };
      hasAtLeastOne = true;
    }
  }

  if (!hasAtLeastOne) {
    showToast("Please enter at least one position.", "warning");
    return;
  }

  const allResults = getGroupResults(groupKey);
  allResults[eventName] = result;

  if (saveGroupResults(groupKey, allResults)) {
    const noteEl = document.getElementById(cfg.saveNoteId);
    if (noteEl) noteEl.textContent = "✓ Results saved. You can update these positions any time.";
    renderGroupCurrentResult(groupKey);
    renderGroupEventCards(groupKey);
    renderResults();
    renderLeaderboard();
    renderAdminStats();
    showToast(`${cfg.label} results saved successfully.`, "success");
  }
}

/* ===== Notification Centre ===== */
function getNotifications() {
  if (supabaseNotifReady) {
    return remoteNotifications;
  }
  try {
    const raw = JSON.parse(localStorage.getItem("cct_notifications"));
    return normalizeAndSortNotifications(raw);
  } catch (error) {
    console.warn("Could not read notifications:", error);
    return [];
  }
}

function saveNotifications(list, options = {}) {
  const normalized = normalizeAndSortNotifications(list);
  remoteNotifications = normalized;
  try {
    localStorage.setItem("cct_notifications", JSON.stringify(normalized));
  } catch (error) {
    console.error("Could not save notifications locally:", error);
    if (!sb) {
      showToast("Unable to save notifications. Check browser storage settings.", "error");
      return false;
    }
  }

  ensureSupabaseClient().then(async client => {
    if (!client) return;
    try {
      if (options.upsertItem) {
        const { error } = await client
          .from("notifications")
          .upsert(mapNotifClientToRow(options.upsertItem), { onConflict: "id" });
        if (error) {
          console.error("Supabase notice upsert error:", error);
          showToast("Cloud notice sync failed: " + error.message, "error");
        }
      } else if (options.deleteId) {
        const { error } = await client
          .from("notifications")
          .delete()
          .eq("id", options.deleteId);
        if (error) {
          console.error("Supabase notice delete error:", error);
          showToast("Cloud notice delete failed: " + error.message, "error");
        }
      } else if (normalized.length) {
        const { error } = await client
          .from("notifications")
          .upsert(normalized.map(mapNotifClientToRow), { onConflict: "id" });
        if (error) {
          console.error("Supabase notices bulk sync error:", error);
          showToast("Cloud notices sync failed: " + error.message, "error");
        }
      }
    } catch (error) {
      console.error("Supabase notice network error:", error);
      showToast("Cloud notice sync failed. Check internet connection.", "error");
    }
  });
  return true;
}

function formatNotifTimestamp(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "Just now";
  return date.toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function updateNotificationBadges() {
  const count = getNotifications().length;
  const label = count > 99 ? "99+" : String(count);
  ["notifCountBadge", "topbarNotifBadge"].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = label;
    el.hidden = count === 0;
  });
}

function resetNotifForm() {
  const form = document.getElementById("notifForm");
  if (form) form.reset();
  const editId = document.getElementById("notifEditId");
  if (editId) editId.value = "";
  const titleEl = document.getElementById("notifFormTitle");
  if (titleEl) titleEl.textContent = "Post Match Schedule / Announcement";
  const submitBtn = document.getElementById("notifSubmitBtn");
  if (submitBtn) submitBtn.textContent = "Publish Notice";
  const cancelBtn = document.getElementById("notifCancelEditBtn");
  if (cancelBtn) cancelBtn.hidden = true;
}

function renderNotifications() {
  const composeCard = document.getElementById("notifComposeCard");
  if (composeCard) {
    composeCard.hidden = !isAdmin;
    if (!isAdmin) resetNotifForm();
  }

  document.querySelectorAll("#notifFilterBar .notif-filter-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.notifFilter === currentNotifFilter);
  });

  const all = getNotifications();
  updateNotificationBadges();

  const listEl = document.getElementById("notificationsList");
  if (!listEl) return;

  const filtered = currentNotifFilter === "All"
    ? all
    : all.filter(item => item.type === currentNotifFilter);

  if (!filtered.length) {
    const emptyMsg = all.length
      ? `No notices found under "${escapeText(currentNotifFilter)}".`
      : (isAdmin
          ? "No match schedules or notices published yet. Use the form above to inform students of venues, timings, and updates."
          : "No match schedules or announcements have been posted yet. Check back soon.");
    listEl.innerHTML = `<div class="notif-empty-state"><span aria-hidden="true">🔔</span><p>${emptyMsg}</p></div>`;
    return;
  }

  listEl.innerHTML = filtered.map(notice => {
    const typeSlug = notice.type.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const divLabel = notice.division === "Men" ? "👨 Men" : (notice.division === "Women" ? "👩 Women" : "Men & Women");
    const divClass = notice.division === "Men" ? "div-men" : (notice.division === "Women" ? "div-women" : "");
    const isUpdated = notice.updatedAt && notice.createdAt && notice.updatedAt !== notice.createdAt;
    const timeLabel = `${isUpdated ? "Updated" : "Posted"} ${formatNotifTimestamp(notice.updatedAt || notice.createdAt)}`;
    const metaChips = [];
    if (notice.venue) metaChips.push(`<span class="notif-meta-chip">📍 <strong>Venue:</strong> ${escapeText(notice.venue)}</span>`);
    if (notice.timing) metaChips.push(`<span class="notif-meta-chip">🕒 <strong>Timing:</strong> ${escapeText(notice.timing)}</span>`);

    return `
      <article class="notif-card type-${escapeText(typeSlug)}${notice.pinned ? " is-pinned" : ""}" data-notif-id="${escapeText(notice.id)}">
        <div class="notif-card-top">
          <div class="notif-badges">
            ${notice.pinned ? '<span class="notif-badge notif-badge-pin">📌 Pinned</span>' : ""}
            <span class="notif-badge notif-badge-type type-${escapeText(typeSlug)}">${escapeText(notice.type)}</span>
            <span class="notif-badge notif-badge-division ${divClass}">${escapeText(divLabel)}</span>
            <span class="notif-badge notif-badge-sport">${escapeText(notice.sport)}</span>
          </div>
          <span class="notif-time">${escapeText(timeLabel)}</span>
        </div>
        <h3 class="notif-card-title">${escapeText(notice.title)}</h3>
        ${metaChips.length ? `<div class="notif-meta-row">${metaChips.join("")}</div>` : ""}
        ${notice.message ? `<p class="notif-card-body">${escapeText(notice.message)}</p>` : ""}
        ${isAdmin ? `
          <div class="notif-card-actions">
            <button type="button" class="notif-action-btn" data-notif-action="pin" data-notif-id="${escapeText(notice.id)}">${notice.pinned ? "Unpin" : "📌 Pin"}</button>
            <button type="button" class="notif-action-btn" data-notif-action="edit" data-notif-id="${escapeText(notice.id)}">✎ Edit</button>
            <button type="button" class="notif-action-btn is-danger" data-notif-action="delete" data-notif-id="${escapeText(notice.id)}">🗑 Delete</button>
          </div>
        ` : ""}
      </article>
    `;
  }).join("");
}

function handleNotifSubmit(event) {
  event.preventDefault();
  if (!isAdmin) {
    showToast("Admin login is required to post notifications.", "warning");
    return;
  }

  const editId = document.getElementById("notifEditId")?.value.trim() || "";
  const title = document.getElementById("notifTitle")?.value.trim() || "";
  const sport = document.getElementById("notifSport")?.value || "General";
  const division = document.getElementById("notifDivision")?.value || "Both";
  const type = document.getElementById("notifType")?.value || "Schedule";
  const venue = document.getElementById("notifVenue")?.value.trim() || "";
  const timing = document.getElementById("notifTiming")?.value.trim() || "";
  const message = document.getElementById("notifMessage")?.value.trim() || "";
  const pinned = Boolean(document.getElementById("notifPinned")?.checked);

  if (!title) {
    showToast("Please enter a title for the notice.", "warning");
    document.getElementById("notifTitle")?.focus();
    return;
  }

  const list = getNotifications();
  const now = new Date().toISOString();

  if (editId) {
    const idx = list.findIndex(item => item.id === editId);
    if (idx !== -1) {
      list[idx] = {
        ...list[idx],
        title,
        sport,
        division,
        type,
        venue,
        timing,
        message,
        pinned,
        updatedAt: now
      };
    } else {
      list.unshift({
        id: editId,
        title,
        sport,
        division,
        type,
        venue,
        timing,
        message,
        pinned,
        createdAt: now,
        updatedAt: now
      });
    }
  } else {
    list.unshift({
      id: "notif_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      title,
      sport,
      division,
      type,
      venue,
      timing,
      message,
      pinned,
      createdAt: now,
      updatedAt: now
    });
  }

  const savedNotice = editId ? list.find(item => item.id === editId) : list[0];
  if (saveNotifications(list, { upsertItem: savedNotice })) {
    resetNotifForm();
    currentNotifFilter = "All";
    renderNotifications();
    renderAdminStats();
    showToast(editId ? "Notice updated successfully." : "Notice published to Notification Centre.", "success");
  }
}

function editNotification(id) {
  if (!isAdmin) return showToast("Admin login is required to edit notices.", "warning");
  const notice = getNotifications().find(item => item.id === id);
  if (!notice) return;

  document.getElementById("notifEditId").value = notice.id;
  document.getElementById("notifTitle").value = notice.title;
  document.getElementById("notifSport").value = notice.sport;
  const divSelect = document.getElementById("notifDivision");
  if (divSelect) divSelect.value = notice.division || "Both";
  document.getElementById("notifType").value = notice.type;
  document.getElementById("notifVenue").value = notice.venue;
  document.getElementById("notifTiming").value = notice.timing;
  document.getElementById("notifMessage").value = notice.message;
  document.getElementById("notifPinned").checked = Boolean(notice.pinned);

  document.getElementById("notifFormTitle").textContent = "Edit Match Schedule / Announcement";
  document.getElementById("notifSubmitBtn").textContent = "Update Notice";
  document.getElementById("notifCancelEditBtn").hidden = false;

  document.getElementById("notifComposeCard")?.scrollIntoView({ behavior: "smooth", block: "start" });
  document.getElementById("notifTitle")?.focus();
}

function togglePinNotification(id) {
  if (!isAdmin) return showToast("Admin login is required to pin notices.", "warning");
  const list = getNotifications();
  const target = list.find(item => item.id === id);
  if (!target) return;

  target.pinned = !target.pinned;
  target.updatedAt = new Date().toISOString();

  if (saveNotifications(list, { upsertItem: target })) {
    renderNotifications();
    showToast(target.pinned ? "Notice pinned to top." : "Notice unpinned.", "info");
  }
}

function deleteNotification(id) {
  if (!isAdmin) return showToast("Admin login is required to delete notices.", "warning");
  const list = getNotifications();
  const target = list.find(item => item.id === id);
  if (!target) return;
  if (!window.confirm(`Delete notice "${target.title}"?`)) return;

  const updated = list.filter(item => item.id !== id);
  if (saveNotifications(updated, { deleteId: id })) {
    if (document.getElementById("notifEditId")?.value === id) resetNotifForm();
    renderNotifications();
    renderAdminStats();
    showToast("Notice deleted.", "info");
  }
}

function refreshAllViewsAfterConfigChange() {
  renderDepartments();
  renderGroupDepartmentOptions("athletics");
  renderGroupDepartmentOptions("indoor");
  renderGroupEventCards("athletics");
  renderGroupEventCards("indoor");
  renderResults();
  renderLeaderboard();
  renderPastChampions();
  renderNotifications();
  renderAdminStats();
  renderAdminTeamsEditor();
  renderAllScheduleEditors();
  updateYearBranding();
  if (currentSport) renderTournament();
  if (currentAthleticsEvent) renderGroupCurrentResult("athletics");
  if (currentIndoorEvent) renderGroupCurrentResult("indoor");
}

function renderAdminTeamsEditor() {
  const grid = document.getElementById("adminTeamsGrid");
  if (!grid) return;

  const departments = getDepartments();
  grid.innerHTML = departments.map(dept => `
    <div class="admin-team-row" data-dept-row="${dept.id}">
      <div class="admin-team-meta">
        <span class="dept-logo" style="background:${dept.color}">${escapeText(dept.short)}</span>
        <small>${escapeText(dept.id)}</small>
      </div>
      <input
        type="text"
        maxlength="40"
        data-dept-name="${dept.id}"
        value="${escapeText(dept.name)}"
        placeholder="Team name"
        ${!isAdmin ? "disabled" : ""}
      >
      <input
        type="text"
        maxlength="5"
        data-dept-short="${dept.id}"
        value="${escapeText(dept.short)}"
        placeholder="Tag"
        title="Short badge (up to 5 chars)"
        ${!isAdmin ? "disabled" : ""}
      >
    </div>
  `).join("");

  const saveBtn = document.getElementById("saveTeamsBtn");
  const resetBtn = document.getElementById("resetTeamsBtn");
  if (saveBtn) saveBtn.disabled = !isAdmin;
  if (resetBtn) resetBtn.disabled = !isAdmin;
}

function saveAdminTeamNames() {
  if (!isAdmin) return showToast("Please log in as admin first.", "warning");

  const updated = {};
  for (const base of DEFAULT_DEPARTMENTS) {
    const nameInput = document.querySelector(`[data-dept-name="${base.id}"]`);
    const shortInput = document.querySelector(`[data-dept-short="${base.id}"]`);
    const name = nameInput ? nameInput.value.trim() : base.name;
    const short = shortInput ? shortInput.value.trim().slice(0, 5) : base.short;

    if (!name) {
      showToast(`Please enter a team name for ${base.id}.`, "warning");
      nameInput?.focus();
      return;
    }

    updated[base.id] = {
      name,
      short: short || base.short
    };
  }

  if (saveDepartmentsData(updated)) {
    refreshAllViewsAfterConfigChange();
    showToast("Team names updated across all sports and leaderboards.", "success");
  }
}

function resetAdminTeamNames() {
  if (!isAdmin) return showToast("Please log in as admin first.", "warning");
  delete remoteStore["cct_departments"];
  try {
    localStorage.removeItem("cct_departments");
  } catch (error) {
    console.warn("Could not clear custom departments:", error);
  }
  removeAppKeyFromSupabase("cct_departments");
  refreshAllViewsAfterConfigChange();
  showToast("Team names reset to defaults.", "success");
}

function renderScheduleEditorUI(container, sportId, options = {}) {
  if (!container || !sportId) return;
  const sport = findSportInCatalog(sportId);
  if (!sport) return;

  const departments = getDepartments();
  const schedule = getSportSchedule(sportId);
  const { showHeader = false, showClose = false, isDark = false } = options;

  const optionHTML = selectedId => departments.map(dept =>
    `<option value="${dept.id}" ${dept.id === selectedId ? "selected" : ""}>${escapeText(dept.name)} (${escapeText(dept.id)})</option>`
  ).join("");

  const rowsHTML = ["qf1", "qf2", "qf3", "qf4"].map((qfId, index) => {
    const pair = schedule[qfId];
    return `
      <div class="schedule-match-row">
        <b>QUARTER FINAL ${index + 1}</b>
        <div class="schedule-vs-row">
          <select class="schedule-select" data-qf="${qfId}" data-slot="0" ${!isAdmin ? "disabled" : ""}>
            ${optionHTML(pair[0])}
          </select>
          <span>VS</span>
          <select class="schedule-select" data-qf="${qfId}" data-slot="1" ${!isAdmin ? "disabled" : ""}>
            ${optionHTML(pair[1])}
          </select>
        </div>
      </div>
    `;
  }).join("");

  const btnClass = isDark ? "tournament-secondary-btn" : "secondary-btn";

  container.innerHTML = `
    ${showHeader ? `<div class="schedule-editor-header"><div><h3>${escapeText(sport.emoji + " " + sport.name)} · Quarter Final Schedule</h3><p>Assign each department to its Quarter Final opponent. Changing a matchup resets saved results for that match.</p></div></div>` : ""}
    <div class="schedule-grid">${rowsHTML}</div>
    <div class="schedule-actions">
      <button type="button" class="${btnClass}" data-schedule-action="randomize" data-sport-id="${sportId}" ${!isAdmin ? "disabled" : ""}>🎲 Randomize</button>
      <button type="button" class="${btnClass}" data-schedule-action="reset" data-sport-id="${sportId}" ${!isAdmin ? "disabled" : ""}>↺ Reset Default</button>
      ${showClose ? `<button type="button" class="${btnClass}" data-schedule-action="close" data-sport-id="${sportId}">Close</button>` : ""}
      <button type="button" class="primary-btn compact-primary" data-schedule-action="save" data-sport-id="${sportId}" ${!isAdmin ? "disabled" : ""}>Save Schedule</button>
    </div>
  `;
}

function renderAllScheduleEditors() {
  const adminSelect = document.getElementById("adminScheduleSport");
  const adminEditor = document.getElementById("adminScheduleEditor");
  const activeSports = getActiveSports();
  if (adminSelect && adminEditor) {
    const previous = adminSelect.value;
    adminSelect.innerHTML = activeSports.map(sport =>
      `<option value="${sport.id}">${escapeText(sport.emoji + " " + sport.name)}</option>`
    ).join("");
    if (activeSports.some(s => s.id === previous)) {
      adminSelect.value = previous;
    }
    renderScheduleEditorUI(adminEditor, adminSelect.value || activeSports[0].id, {
      showHeader: false,
      showClose: false,
      isDark: false
    });
  }

  const tournamentEditor = document.getElementById("tournamentScheduleEditor");
  if (tournamentEditor && !tournamentEditor.hidden && currentSport) {
    renderScheduleEditorUI(tournamentEditor, currentSport.id, {
      showHeader: true,
      showClose: true,
      isDark: true
    });
  }
}

function readScheduleFromContainer(container) {
  const pairings = {};
  for (const qfId of ["qf1", "qf2", "qf3", "qf4"]) {
    const s0 = container.querySelector(`[data-qf="${qfId}"][data-slot="0"]`)?.value || "";
    const s1 = container.querySelector(`[data-qf="${qfId}"][data-slot="1"]`)?.value || "";
    pairings[qfId] = [s0, s1];
  }
  return pairings;
}

function saveSportSchedule(sportId, pairings) {
  if (!isAdmin) return showToast("Please log in as admin first.", "warning");

  const picked = [];
  for (const qfId of ["qf1", "qf2", "qf3", "qf4"]) {
    const [t1, t2] = pairings[qfId] || [];
    if (!t1 || !t2) {
      showToast("Select two departments for every Quarter Final match.", "warning");
      return;
    }
    if (t1 === t2) {
      showToast(`${department(t1)?.name || t1} cannot play against itself.`, "warning");
      return;
    }
    picked.push(t1, t2);
  }

  const unique = new Set(picked);
  if (unique.size !== DEFAULT_DEPARTMENTS.length) {
    const counts = {};
    picked.forEach(id => { counts[id] = (counts[id] || 0) + 1; });
    const dupId = Object.keys(counts).find(id => counts[id] > 1);
    const dupName = dupId ? (department(dupId)?.name || dupId) : "a department";
    showToast(`Each department must appear once. ${dupName} is selected more than once.`, "warning");
    return;
  }

  const allSchedules = getAllSchedules();
  allSchedules[sportId] = pairings;
  if (!saveSchedulesMap(allSchedules)) return;

  // Clear saved results only for QF slots whose teams changed (and their downstream SF/Final).
  const results = getSportResults(sportId);
  const descendants = {
    qf1: ["sf1", "final"],
    qf2: ["sf1", "final"],
    qf3: ["sf2", "final"],
    qf4: ["sf2", "final"]
  };
  let resultsChanged = false;
  for (const qfId of ["qf1", "qf2", "qf3", "qf4"]) {
    const saved = results[qfId];
    const [t1, t2] = pairings[qfId];
    if (saved && (saved.team1 !== t1 || saved.team2 !== t2)) {
      delete results[qfId];
      (descendants[qfId] || []).forEach(depId => delete results[depId]);
      resultsChanged = true;
    }
  }
  if (resultsChanged) saveSportResults(sportId, results);

  renderResults();
  renderLeaderboard();
  renderAdminStats();
  renderAllScheduleEditors();
  if (currentSport && currentSport.id === sportId) renderTournament();

  const sportName = findSportInCatalog(sportId)?.name || sportId;
  showToast(`${DIVISION_CONFIG[currentDivision].label} ${sportName} match schedule saved.`, "success");
}

function updateDivisionInterface() {
  const cfg = DIVISION_CONFIG[currentDivision] || DIVISION_CONFIG.men;
  const activeSports = getActiveSports();

  document.querySelectorAll("[data-division]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.division === currentDivision);
  });

  const sidebarTitle = document.getElementById("sidebarDivisionTitle");
  if (sidebarTitle) sidebarTitle.textContent = `Sai Olampiya ${getActiveYear()} · ${currentDivision === "women" ? "Women" : "Men"}`;

  ["topbarDivisionLabel", "sportsDivisionLabel", "tournamentDivisionLabel", "adminDivisionLabel", "resultsDivisionLabel"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = cfg.title;
  });

  const statCount = document.getElementById("statSportsCount");
  if (statCount) statCount.textContent = String(activeSports.length).padStart(2, "0");

  const statSub = document.getElementById("statSportsSub");
  if (statSub) {
    statSub.textContent = currentDivision === "women"
      ? "Volleyball, Kabaddi, Throw Ball, Kho-Kho, Tug of War"
      : "Men's championship events";
  }

  const sportsNote = document.getElementById("sportsDivisionNote");
  if (sportsNote) {
    sportsNote.textContent = currentDivision === "women"
      ? "Women's Division (5 group sports including Throw Ball, plus Athletics & Indoor Games)."
      : "Men's Division (6 group sports including Cricket & Football, plus Athletics & Indoor Games).";
  }
}

function setDivision(division) {
  const next = division === "women" ? "women" : "men";
  if (next === currentDivision) return;

  currentDivision = next;
  saveCurrentDivision(currentDivision);
  leaderboardScope = currentDivision;

  currentSport = null;
  currentAthleticsEvent = null;
  currentIndoorEvent = null;
  setAthleticsExpanded(false);
  setIndoorExpanded(false);

  const schedulePanel = document.getElementById("tournamentScheduleEditor");
  if (schedulePanel) {
    schedulePanel.hidden = true;
    schedulePanel.innerHTML = "";
  }

  updateDivisionInterface();
  renderSportCards();
  refreshAllViewsAfterConfigChange();
  showView("overview");

  showToast(`Switched to ${DIVISION_CONFIG[currentDivision].label} Division.`, "info");
}

function randomizeScheduleInputs(container) {
  const ids = DEFAULT_DEPARTMENTS.map(d => d.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  ["qf1", "qf2", "qf3", "qf4"].forEach((qfId, idx) => {
    const sel0 = container.querySelector(`[data-qf="${qfId}"][data-slot="0"]`);
    const sel1 = container.querySelector(`[data-qf="${qfId}"][data-slot="1"]`);
    if (sel0) sel0.value = ids[idx * 2];
    if (sel1) sel1.value = ids[idx * 2 + 1];
  });
  showToast("Pairings shuffled. Click Save Schedule to apply.", "info");
}

function updateAdminInterface() {
  isAdmin = authSession?.role === "admin";
  const loginButton = document.getElementById("adminLoginBtn");
  const logoutButton = document.getElementById("logoutBtn");
  const role = document.getElementById("roleIndicator");
  const notice = document.getElementById("adminNotice");
  const adminNav = document.getElementById("adminNavLink");

  if (adminNav) adminNav.hidden = !isAdmin;

  if (loginButton) {
    loginButton.hidden = isAdmin;
    loginButton.textContent = "Admin Login";
  }

  if (logoutButton) {
    logoutButton.hidden = !authSession;
  }

  if (role) {
    if (isAdmin) {
      role.textContent = "🛡️ Admin Mode";
      role.title = authSession?.email ? `Signed in as ${authSession.email}` : "Admin Mode";
    } else if (authSession?.role === "student") {
      const label = authSession.studentId
        ? `${authSession.studentName} (${authSession.studentId})`
        : authSession.studentName;
      role.textContent = `🎓 ${label} · View Only`;
      role.title = "";
    } else {
      role.textContent = "Not Signed In";
      role.title = "";
    }
    role.classList.toggle("admin-active", isAdmin);
    role.classList.toggle("student-active", authSession?.role === "student");
  }

  if (notice) {
    notice.textContent = isAdmin
      ? "Admin mode is active. All changes sync live with Supabase."
      : "Student view is read-only. Supabase Admin login is required to enter or modify any data.";
  }

  if (!isAdmin && document.getElementById("adminView")?.classList.contains("active-view")) {
    showView("overview");
  }

  renderAdminStats();
  renderDepartments();
  renderGroupEventCards("athletics");
  renderGroupEventCards("indoor");
  renderNotifications();
  renderPastChampions();
  renderAdminTeamsEditor();
  renderAllScheduleEditors();
  updateYearBranding();

  if (currentSport) {
    if (!isAdmin) {
      const schedulePanel = document.getElementById("tournamentScheduleEditor");
      if (schedulePanel) schedulePanel.hidden = true;
    }
    renderTournament();
  }
  if (currentAthleticsEvent) {
    const activeViewId = document.querySelector(".view.active-view")?.id;
    openGroupEvent("athletics", currentAthleticsEvent);
    if (activeViewId && activeViewId !== "athleticsView") {
      showView(activeViewId.replace(/View$/, ""));
    }
  }
  if (currentIndoorEvent) {
    const activeViewId = document.querySelector(".view.active-view")?.id;
    openGroupEvent("indoor", currentIndoorEvent);
    if (activeViewId && activeViewId !== "indoorView") {
      showView(activeViewId.replace(/View$/, ""));
    }
  }
}

function renderAdminStats() {
  const target = document.getElementById("adminStats");
  if (!target) return;

  let completedMatches = 0;

  getActiveSports().forEach(sport => {
    const results = getSportResults(sport.id);
    completedMatches += MATCHES.filter(match => winnerOf(match.id, results)).length;
  });

  const athleticsCount = Object.keys(getAthleticsResults()).length;
  const indoorCount = Object.keys(getIndoorResults()).length;
  const notifCount = getNotifications().length;

  target.innerHTML = `
    <article><small>${DIVISION_CONFIG[currentDivision].title} MATCHES</small><strong>${completedMatches}</strong></article>
    <article><small>ATHLETICS COMPLETED</small><strong>${athleticsCount}/${ATHLETICS_EVENTS.length}</strong></article>
    <article><small>INDOOR GAMES COMPLETED</small><strong>${indoorCount}/${INDOOR_EVENTS.length}</strong></article>
    <article><small>MATCH NOTICES POSTED</small><strong>${notifCount}</strong></article>
  `;
}

function buildDivisionBackupPayload(division) {
  return {
    schedules: getAllSchedules(division),
    sports: Object.fromEntries(getActiveSports(division).map(sport => [sport.id, getSportResults(sport.id, division)])),
    athletics: getGroupResults("athletics", division),
    indoor: getGroupResults("indoor", division)
  };
}

function exportBackup() {
  if (!isAdmin) return showToast("Admin login is required to export data.", "warning");
  const menPayload = buildDivisionBackupPayload("men");
  const womenPayload = buildDivisionBackupPayload("women");
  const backup = {
    app: "Campus Championship Tracker",
    version: 5,
    exportedAt: new Date().toISOString(),
    activeYear: getActiveYear(),
    pastChampions: getPastChampionsMap(),
    departments: safeRead("cct_departments", {}),
    divisions: {
      men: menPayload,
      women: womenPayload
    },
    schedules: menPayload.schedules,
    sports: menPayload.sports,
    athletics: menPayload.athletics,
    indoor: menPayload.indoor,
    notifications: getNotifications()
  };
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `sai-olampiya-backup-${new Date().toISOString().slice(0,10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showToast("Backup downloaded successfully.", "success");
}

function restoreDivisionPayload(division, payload) {
  if (!payload || typeof payload !== "object") return true;
  const validSportIds = getActiveSports(division).map(sport => sport.id);
  if (payload.sports && typeof payload.sports === "object" && !Array.isArray(payload.sports)) {
    for (const id of validSportIds) {
      const value = payload.sports[id] || {};
      if (typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${division} results for ${id}.`);
      if (!saveSportResults(id, value, division)) return false;
    }
  }
  if (payload.athletics && typeof payload.athletics === "object" && !Array.isArray(payload.athletics)) {
    if (!saveGroupResults("athletics", payload.athletics, division)) return false;
  }
  if (payload.indoor && typeof payload.indoor === "object" && !Array.isArray(payload.indoor)) {
    if (!saveGroupResults("indoor", payload.indoor, division)) return false;
  }
  if (payload.schedules && typeof payload.schedules === "object" && !Array.isArray(payload.schedules)) {
    if (!saveSchedulesMap(payload.schedules, division)) return false;
  }
  return true;
}

async function importBackup(file) {
  if (!isAdmin) return showToast("Admin login is required to import data.", "warning");
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    if (!backup || backup.app !== "Campus Championship Tracker") {
      throw new Error("This file is not a valid Campus Championship Tracker backup.");
    }

    if (backup.divisions && typeof backup.divisions === "object") {
      if (!restoreDivisionPayload("men", backup.divisions.men)) return;
      if (!restoreDivisionPayload("women", backup.divisions.women)) return;
    } else {
      if (!backup.sports || typeof backup.sports !== "object" || Array.isArray(backup.sports) || !backup.athletics || typeof backup.athletics !== "object" || Array.isArray(backup.athletics)) {
        throw new Error("This file is not a valid Campus Championship Tracker backup.");
      }
      if (!restoreDivisionPayload("men", backup)) return;
    }

    if (Array.isArray(backup.notifications)) {
      if (!saveNotifications(backup.notifications)) return;
    }

    if (backup.departments && typeof backup.departments === "object" && !Array.isArray(backup.departments)) {
      saveDepartmentsData(backup.departments);
    }

    if (typeof backup.activeYear === "string" && /^\d{4}$/.test(backup.activeYear)) {
      saveActiveYear(backup.activeYear);
    }
    if (backup.pastChampions && typeof backup.pastChampions === "object" && !Array.isArray(backup.pastChampions)) {
      savePastChampionsMap(backup.pastChampions);
    }

    refreshAllViewsAfterConfigChange();
    if (currentAthleticsEvent) openGroupEvent("athletics", currentAthleticsEvent);
    if (currentIndoorEvent) openGroupEvent("indoor", currentIndoorEvent);
    showToast("Backup restored successfully.", "success");
  } catch (error) {
    console.error(error);
    showToast(error.message || "Could not import this backup.", "error");
  }
}

function switchAuthTab(tab) {
  const isAdminTab = tab === "admin";
  document.querySelectorAll(".auth-tab").forEach(btn => {
    const active = btn.dataset.authTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  const studentForm = document.getElementById("studentAuthForm");
  const adminForm = document.getElementById("adminAuthForm");
  if (studentForm) studentForm.hidden = isAdminTab;
  if (adminForm) adminForm.hidden = !isAdminTab;

  const studentErr = document.getElementById("studentAuthError");
  const adminErr = document.getElementById("adminAuthError");
  if (studentErr) studentErr.hidden = true;
  if (adminErr) adminErr.hidden = true;
}

function openAuthModal(defaultTab = "student", allowCancel = false) {
  const overlay = document.getElementById("authOverlay");
  if (!overlay) return;

  switchAuthTab(defaultTab);
  const cancelBtn = document.getElementById("authCancelBtn");
  if (cancelBtn) cancelBtn.hidden = !allowCancel;

  const emailInput = document.getElementById("adminEmailInput");
  const passInput = document.getElementById("adminPasswordInput");
  if (passInput) {
    passInput.value = "";
    passInput.type = "password";
  }
  const eyeBtn = document.getElementById("togglePasswordVis");
  if (eyeBtn) eyeBtn.textContent = "Show";

  overlay.hidden = false;

  requestAnimationFrame(() => {
    if (defaultTab === "admin") {
      if (emailInput && !emailInput.value.trim()) {
        emailInput.focus();
      } else {
        passInput?.focus();
      }
    } else {
      document.getElementById("studentNameInput")?.focus();
    }
  });
}

function closeAuthModal() {
  const overlay = document.getElementById("authOverlay");
  if (overlay) overlay.hidden = true;
}

function loginAsStudent(name, usn) {
  const cleanName = name.trim();
  const cleanUsn = usn.trim();
  const errEl = document.getElementById("studentAuthError");

  if (!cleanName) {
    if (errEl) {
      errEl.textContent = "Please enter your name to sign in as a student.";
      errEl.hidden = false;
    }
    return;
  }

  authSession = { role: "student", studentName: cleanName, studentId: cleanUsn };
  setAuthSession(authSession);
  closeAuthModal();
  updateAdminInterface();
  showToast(`Signed in as ${cleanName} (View Only).`, "info");
}

async function loginAsAdmin(email, password) {
  const cleanEmail = email.trim();
  const errEl = document.getElementById("adminAuthError");
  const submitBtn = document.getElementById("adminAuthSubmitBtn");
  const showErr = msg => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.hidden = false;
    }
  };

  if (!cleanEmail || !password) {
    showErr("Please enter both your admin email and password.");
    return;
  }

  if (errEl) errEl.hidden = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Verifying...";
  }

  try {
    const client = await ensureSupabaseClient();
    if (!client) {
      showErr("Supabase SDK could not load. Check your internet connection and reload.");
      return;
    }

    const { data, error } = await client.auth.signInWithPassword({
      email: cleanEmail,
      password
    });

    if (error || !data?.user) {
      showErr(error?.message || "Invalid admin credentials.");
      const passInput = document.getElementById("adminPasswordInput");
      if (passInput) {
        passInput.value = "";
        passInput.focus();
      }
      return;
    }

    authSession = { role: "admin", email: data.user.email || cleanEmail };
    setAuthSession(authSession);
    closeAuthModal();
    updateAdminInterface();
    showToast("Admin Mode unlocked via Supabase Auth.", "success");

    const activeViewId = document.querySelector(".view.active-view")?.id;
    if (!activeViewId || activeViewId === "overviewView") {
      showView("admin");
    }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Unlock Admin Controls";
    }
  }
}

async function logoutUser() {
  const wasAdmin = isAdmin;
  authSession = null;
  setAuthSession(null);
  if (wasAdmin && sb) {
    try {
      await sb.auth.signOut();
    } catch (error) {
      console.warn("Supabase signOut warning:", error);
    }
  }
  showView("overview");
  updateAdminInterface();
  openAuthModal("student", false);
  showToast("Signed out. Choose Student or Admin login to continue.", "info");
}

function toggleAdminMode(stayOnCurrentView = false) {
  if (isAdmin) {
    logoutUser();
    return;
  }
  openAuthModal("admin", Boolean(authSession));
}

async function connectSupabaseInBackground() {
  const client = await ensureSupabaseClient();
  if (!client) {
    if (authSession?.role === "admin") {
      authSession = null;
      setAuthSession(null);
      updateAdminInterface();
      openAuthModal("student", false);
    }
    return;
  }

  try {
    const { data } = await client.auth.getSession();
    if (data?.session?.user) {
      authSession = { role: "admin", email: data.session.user.email || "Admin" };
      setAuthSession(authSession);
      closeAuthModal();
      updateAdminInterface();
    } else if (authSession?.role === "admin") {
      authSession = null;
      setAuthSession(null);
      updateAdminInterface();
      openAuthModal("student", false);
    }
  } catch (error) {
    console.warn("Could not check Supabase auth session:", error);
  }

  client.auth.onAuthStateChange((event, session) => {
    if (session?.user) {
      authSession = { role: "admin", email: session.user.email || "Admin" };
      setAuthSession(authSession);
      closeAuthModal();
      updateAdminInterface();
    } else if (event === "SIGNED_OUT" && authSession?.role === "admin") {
      authSession = null;
      setAuthSession(null);
      updateAdminInterface();
    }
  });

  const loaded = await syncNowFromCloud({ showErrors: true });
  if (loaded) {
    subscribeToRealtime();
  }

  if (!cloudPollTimer) {
    cloudPollTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        syncNowFromCloud();
      }
    }, 12000);
  }
}

function setupPwaSupport() {
  if (
    "serviceWorker" in navigator &&
    (window.location.protocol === "https:" ||
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1")
  ) {
    navigator.serviceWorker.register("./sw.js").catch(error => {
      console.warn("Service worker registration skipped:", error);
    });
  }

  const installBtn = document.getElementById("installAppBtn");

  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    deferredInstallPrompt = event;
    if (installBtn) installBtn.hidden = false;
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    if (installBtn) installBtn.hidden = true;
    showToast("Sai Olampiya installed on your device!", "success");
  });

  installBtn?.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    if (outcome === "accepted") {
      installBtn.hidden = true;
    }
    deferredInstallPrompt = null;
  });
}

function bindEventListeners() {
  if (listenersBound) return;
  listenersBound = true;
  setupPwaSupport();

  window.addEventListener("resize", () =>
    requestAnimationFrame(drawTournamentConnections)
  );

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      syncNowFromCloud();
    }
  });

  window.addEventListener("focus", () => {
    syncNowFromCloud();
  });

  document.getElementById("syncCloudBtn")?.addEventListener("click", () => {
    syncNowFromCloud({ announce: true, showErrors: true });
  });

  window.addEventListener("storage", event => {
    if (
      !event.key ||
      event.key.startsWith("cct_results_") ||
      event.key.startsWith("cct_women_") ||
      event.key === "cct_athletics_results" ||
      event.key === "cct_indoor_results" ||
      event.key === "cct_notifications" ||
      event.key === "cct_departments" ||
      event.key === "cct_schedules" ||
      event.key === "cct_active_year" ||
      event.key === "cct_past_champions"
    ) {
      refreshAllViewsAfterConfigChange();
    }
  });

  // Scores are saved only when the administrator clicks "Save Result".
  // This avoids re-rendering the match card while an existing result is being edited.

  document.addEventListener("click", event => {
    if (event.target.closest("#heroPastChampionsBtn")) {
      showView("leaderboard");
      renderLeaderboard();
      renderPastChampions();
      document.getElementById("pastChampionsCard")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    if (event.target.closest("#togglePastEditBtn")) {
      openPastChampionEditor();
      return;
    }

    if (event.target.closest("#cancelPastEditBtn")) {
      const form = document.getElementById("pastChampionForm");
      if (form) form.hidden = true;
      return;
    }

    if (event.target.closest("#fillCurrentChampionsBtn")) {
      fillPastFormFromCurrentStandings();
      return;
    }

    const divisionBtn = event.target.closest("[data-division]");
    if (divisionBtn) {
      setDivision(divisionBtn.dataset.division);
      return;
    }

    const lbScopeBtn = event.target.closest("[data-lb-scope]");
    if (lbScopeBtn) {
      leaderboardScope = lbScopeBtn.dataset.lbScope || currentDivision;
      renderLeaderboard();
      return;
    }

    const authTab = event.target.closest("[data-auth-tab]");
    if (authTab) {
      switchAuthTab(authTab.dataset.authTab);
      return;
    }

    if (event.target.closest("#authCancelBtn")) {
      closeAuthModal();
      return;
    }

    if (event.target.closest("#logoutBtn")) {
      logoutUser();
      return;
    }

    if (event.target.closest("#adminLoginBtn")) {
      openAuthModal("admin", Boolean(authSession));
      return;
    }

    if (event.target.closest("[data-unlock-admin]")) {
      openAuthModal("admin", Boolean(authSession));
      return;
    }

    if (event.target.closest("#editDepartmentsBtn")) {
      showView("admin");
      document.getElementById("adminTeamsCard")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    if (event.target.closest("#saveTeamsBtn")) {
      saveAdminTeamNames();
      return;
    }

    if (event.target.closest("#resetTeamsBtn")) {
      resetAdminTeamNames();
      return;
    }

    if (event.target.closest("#toggleTournamentSchedule")) {
      if (!currentSport || !isAdmin) return;
      const panel = document.getElementById("tournamentScheduleEditor");
      if (!panel) return;
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        renderScheduleEditorUI(panel, currentSport.id, { showHeader: true, showClose: true, isDark: true });
      }
      renderTournamentModeBanner();
      return;
    }

    const scheduleActionBtn = event.target.closest("[data-schedule-action]");
    if (scheduleActionBtn) {
      const action = scheduleActionBtn.dataset.scheduleAction;
      const sportId = scheduleActionBtn.dataset.sportId;
      const container = scheduleActionBtn.closest("#tournamentScheduleEditor, #adminScheduleEditor");
      if (action === "close" && container) {
        container.hidden = true;
        renderTournamentModeBanner();
      } else if (action === "randomize" && container) {
        if (!isAdmin) return showToast("Please log in as admin first.", "warning");
        randomizeScheduleInputs(container);
      } else if (action === "reset" && sportId) {
        saveSportSchedule(sportId, {
          qf1: [...DEFAULT_QF_PAIRINGS.qf1],
          qf2: [...DEFAULT_QF_PAIRINGS.qf2],
          qf3: [...DEFAULT_QF_PAIRINGS.qf3],
          qf4: [...DEFAULT_QF_PAIRINGS.qf4]
        });
      } else if (action === "save" && container && sportId) {
        saveSportSchedule(sportId, readScheduleFromContainer(container));
      }
      return;
    }

    const readonlyScore = event.target.closest(".team-score[readonly]");
    if (readonlyScore && !isAdmin) {
      showToast("View-only mode: Students cannot edit scores.", "warning");
      return;
    }

    const adminQuick = event.target.closest("[data-admin-go]");

    if (adminQuick) {
      if (adminQuick.dataset.openAthletics) {
        showView("sports");
        setAthleticsExpanded(true);
        setIndoorExpanded(false);
      } else if (adminQuick.dataset.openIndoor) {
        showView("sports");
        setIndoorExpanded(true);
        setAthleticsExpanded(false);
      } else {
        showView(adminQuick.dataset.adminGo);
        if (adminQuick.dataset.adminGo === "notifications") renderNotifications();
      }

      return;
    }

    if (event.target.closest("#topbarNotifBtn")) {
      showView("notifications");
      renderNotifications();
      return;
    }

    const notifFilterBtn = event.target.closest("[data-notif-filter]");
    if (notifFilterBtn) {
      currentNotifFilter = notifFilterBtn.dataset.notifFilter || "All";
      renderNotifications();
      return;
    }

    const notifActionBtn = event.target.closest("[data-notif-action]");
    if (notifActionBtn) {
      const action = notifActionBtn.dataset.notifAction;
      const notifId = notifActionBtn.dataset.notifId;
      if (action === "pin") togglePinNotification(notifId);
      else if (action === "edit") editNotification(notifId);
      else if (action === "delete") deleteNotification(notifId);
      return;
    }

    if (event.target.closest("#notifCancelEditBtn")) {
      resetNotifForm();
      return;
    }

    const athleticsEventButton = event.target.closest("[data-athletics-event]");

    if (athleticsEventButton) {
      openGroupEvent("athletics", athleticsEventButton.dataset.athleticsEvent);
      return;
    }

    const indoorEventButton = event.target.closest("[data-indoor-event]");

    if (indoorEventButton) {
      openGroupEvent("indoor", indoorEventButton.dataset.indoorEvent);
      return;
    }

    const sportButton = event.target.closest("[data-sport]");

    if (sportButton) {
      openSport(sportButton.dataset.sport);
      return;
    }

    const athleticsCard = event.target.closest("[data-athletics-card]");

    if (athleticsCard) {
      showView("sports");
      setAthleticsExpanded(true);
      setIndoorExpanded(false);
      return;
    }

    const indoorCard = event.target.closest("[data-indoor-card]");

    if (indoorCard) {
      showView("sports");
      setIndoorExpanded(true);
      setAthleticsExpanded(false);
      return;
    }

    const nav = event.target.closest("[data-view]");

    if (nav) {
      event.preventDefault();
      if (nav.dataset.view === "sports") {
        setAthleticsExpanded(false);
        setIndoorExpanded(false);
      }
      showView(nav.dataset.view);

      if (nav.dataset.view === "results") renderResults();
      if (nav.dataset.view === "leaderboard") renderLeaderboard();
      if (nav.dataset.view === "notifications") renderNotifications();

      return;
    }

    const go = event.target.closest("[data-go]");

    if (go) {
      if (go.dataset.go === "sports") {
        setAthleticsExpanded(false);
        setIndoorExpanded(false);
      }
      showView(go.dataset.go);
      return;
    }

    if (event.target.closest("#saveAthleticsResult")) {
      saveGroupResult("athletics");
      return;
    }

    if (event.target.closest("#saveIndoorResult")) {
      saveGroupResult("indoor");
      return;
    }

    const save = event.target.closest("[data-save-match]");

    if (save) {
      saveMatch(save.dataset.saveMatch);
      return;
    }
  });

  document.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    const scoreInput = event.target.closest(".match-card .team-score");
    if (!scoreInput || !isAdmin) return;
    const matchId = scoreInput.closest(".match-card")?.dataset.match;
    if (matchId) {
      event.preventDefault();
      saveMatch(matchId);
    }
  });

  document.getElementById("studentAuthForm")?.addEventListener("submit", event => {
    event.preventDefault();
    loginAsStudent(
      document.getElementById("studentNameInput")?.value || "",
      document.getElementById("studentUsnInput")?.value || ""
    );
  });

  document.getElementById("adminAuthForm")?.addEventListener("submit", event => {
    event.preventDefault();
    loginAsAdmin(
      document.getElementById("adminEmailInput")?.value || "",
      document.getElementById("adminPasswordInput")?.value || ""
    );
  });

  document.getElementById("togglePasswordVis")?.addEventListener("click", event => {
    const input = document.getElementById("adminPasswordInput");
    if (!input) return;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    event.currentTarget.textContent = show ? "Hide" : "Show";
  });

  document.getElementById("adminPasswordForm")?.addEventListener("submit", async event => {
    event.preventDefault();
    const client = await ensureSupabaseClient();
    if (!isAdmin || !client) return showToast("Supabase Admin access required.", "warning");
    const newPass = document.getElementById("newAdminPassword")?.value || "";
    const confirmPass = document.getElementById("confirmAdminPassword")?.value || "";
    if (newPass.length < 6) {
      showToast("Password must be at least 6 characters.", "warning");
      return;
    }
    if (newPass !== confirmPass) {
      showToast("Passwords do not match.", "error");
      return;
    }
    const { error } = await client.auth.updateUser({ password: newPass });
    if (error) {
      showToast("Password update failed: " + error.message, "error");
      return;
    }
    event.target.reset();
    showToast("Admin password updated in Supabase Auth.", "success");
  });

  document.getElementById("adminScheduleSport")?.addEventListener("change", event => {
    const editor = document.getElementById("adminScheduleEditor");
    if (editor) {
      renderScheduleEditorUI(editor, event.target.value, {
        showHeader: false,
        showClose: false,
        isDark: false
      });
    }
  });

  document.getElementById("exportDataBtn").addEventListener("click", exportBackup);
  document.getElementById("importDataBtn").addEventListener("click", () => {
    if (!isAdmin) return showToast("Please log in as admin first.", "warning");
    document.getElementById("importDataFile").click();
  });
  document.getElementById("importDataFile").addEventListener("change", event => {
    importBackup(event.target.files[0]);
    event.target.value = "";
  });

  document.getElementById("notifForm")?.addEventListener("submit", handleNotifSubmit);

  document.getElementById("adminYearForm")?.addEventListener("submit", event => {
    event.preventDefault();
    if (!isAdmin) return showToast("Admin login is required to change the championship year.", "warning");
    const year = document.getElementById("adminActiveYearSelect")?.value || DEFAULT_ACTIVE_YEAR;
    if (saveActiveYear(year)) {
      updateYearBranding();
      renderChampionAnnouncements();
      renderPastChampions();
      showToast(`Championship updated to Sai Olampiya ${year}.`, "success");
    }
  });

  document.getElementById("pastChampionYearSelect")?.addEventListener("change", event => {
    selectedPastYear = event.target.value;
    const form = document.getElementById("pastChampionForm");
    if (form) form.hidden = true;
    renderPastChampions();
  });

  document.getElementById("pastChampionForm")?.addEventListener("submit", savePastChampionRecord);

  document.getElementById("backToSports").addEventListener("click", () => {
    setAthleticsExpanded(false);
    setIndoorExpanded(false);
    showView("sports");
  });

  document.getElementById("backToAthletics").addEventListener("click", () =>
    showView("sports")
  );

  document.getElementById("backToIndoor")?.addEventListener("click", () =>
    showView("sports")
  );

  document.getElementById("menuToggle").addEventListener("click", () => {
    document.getElementById("sidebar").classList.toggle("open");
  });

  document.getElementById("athleticsToggle").addEventListener("click", event => {
    const expanded = event.currentTarget.getAttribute("aria-expanded") === "true";
    setAthleticsExpanded(!expanded);
  });

  document.getElementById("exitAthleticsBtn")?.addEventListener("click", () => {
    setAthleticsExpanded(false);
  });

  document.getElementById("indoorToggle")?.addEventListener("click", event => {
    const expanded = event.currentTarget.getAttribute("aria-expanded") === "true";
    setIndoorExpanded(!expanded);
  });

  document.getElementById("exitIndoorBtn")?.addEventListener("click", () => {
    setIndoorExpanded(false);
  });
}

function initializeApp() {
  // Always bind interactive controls first so the UI never freezes on network/auth checks.
  bindEventListeners();

  try {
    updateYearBranding();
    updateDivisionInterface();
    renderSportCards();
    renderDepartments();
    renderGroupEventCards("athletics");
    renderGroupEventCards("indoor");
    setAthleticsExpanded(false);
    setIndoorExpanded(false);
    renderResults();
    renderLeaderboard();
    renderPastChampions();
    renderNotifications();
    renderGroupDepartmentOptions("athletics");
    renderGroupDepartmentOptions("indoor");
    updateAdminInterface();

    if (!authSession) {
      openAuthModal("student", false);
    }
  } catch (error) {
    console.error("Initial render error:", error);
    showToast("Initialization warning: " + error.message, "error");
  }

  connectSupabaseInBackground();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeApp);
} else {
  initializeApp();
}