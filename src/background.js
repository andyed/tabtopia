/**
 * Tabtopia - Background Service Worker
 * 
 * This service worker powers the tab visualization and relationship tracking system.
 * It serves as the central data hub that maintains tab state across the browser
 * and provides real-time updates to visualization components.
 * 
 * Architecture Overview:
 * - Uses Maps for efficient tab and window state tracking
 * - Implements a comprehensive event system for real-time UI updates
 * - Leverages Chrome's webNavigation API for accurate navigation tracking
 * - Features an intelligent favicon queue system with progressive retries
 * - Provides bidirectional tab relationship mapping for graph visualization
 * 
 * Data Flow:
 * 1. Chrome events (tab created, updated, etc.) → Background script
 * 2. Background script processes and updates browserState
 * 3. Notifications sent to visualization components
 * 4. UI updates reflect current browser state
 */

// Import utility functions
import "./logging.js";
import "./lib/hero-preview-cache.js"; // Cache retention only; no background image downloads.
import { extractSearchQuery, isLikelyRedirect } from "./lib/url-utils.js";
import { pushSnapshot, setRequestHandler } from "./bridge-client.js";
import {
    clearRecentHistoryCache,
    refreshRecentHistoryCache
} from "./lib/history-cache.js";
import { selectLiveFocusedTab } from "./lib/live-focus.js";
import { RevisitStore } from "./lib/revisit-store.js";
import {
    compactBrowserState,
    compactHeroImageRecord,
    compactHeroImageStore,
    isStorageQuotaError,
    staleTabActivityKeys,
    mergeHeroImageStore,
    storageByteLength
} from "./lib/storage-retention.js";
import {
    RankingDiagnostics
} from "./lib/ranking-diagnostics.js";
import {
    buildRecallCandidate,
    escapeOmniboxText,
    formatRelativeAccess,
    normalizeQuery,
    rankTabs
} from "./lib/tab-recall.js";
import { parseSearchQuery, passesFilters, bookmarkFacts } from "./lib/search-operators.js";
import { buildShadowPredictions } from "./lib/shadow-ranking.js";
import {
    PredictionExposureStore, assignArm, orderByTabIds, predictLikelyTabs
} from "./lib/prediction-exposure.js";
import { CloseActivationTracker } from "./lib/close-activation.js";
import { captureReplayFeatures } from "./lib/ranking-replay.js";
import { resolveActivationOrigin } from "./lib/activation-origin.js";
import { HomeContextDiagnostics } from "./lib/home-context-diagnostics.js";
import { HomeRecommendationStore } from "./lib/home-recommendation-store.js";
import { recommendationIdentity } from "./lib/home-recommendations.js";
import { RevisitStudy } from "./lib/revisit-study.js";
import { BookmarkIntentStudy } from "./lib/bookmark-intent.js";
import { purgeDeletedHistory } from "./lib/history-deletion.js";

// A deletion can arrive while the initial storage read is in flight. Replay
// only those startup removals after restore, then discard this transient queue.
let pendingStartupHistoryRemovals = [];

// Repair the durable corpus before any initializer gets a chance to write.
// A profile already at quota cannot even save a tiny setting or active-tab
// projection until the legacy unbounded browserState value is replaced.
const storageRepairReady = repairStoragePressure()
    .catch(error => globalThis.TabtopiaLogger.warn("[Storage] startup compaction failed", error));

const revisitStore = new RevisitStore(chrome.storage.local);
const revisitReady = storageRepairReady.then(() => revisitStore.init()).catch(error => {
    globalThis.TabtopiaLogger.warn("[RevisitStore] initialization failed; omnibox will use recency fallback", error);
    return null;
});
const rankingDiagnostics = new RankingDiagnostics(chrome.storage.local, chrome.storage.session);
let rankingDiagnosticsInstallType = "normal";
const rankingDiagnosticsReady = storageRepairReady.then(initializeRankingDiagnostics);
// Shown-prediction experiment. UI follows its own setting; its counts are
// written only while ranking diagnostics are on.
const predictionExposure = new PredictionExposureStore(chrome.storage.local);
const predictionExposureReady = rankingDiagnosticsReady
    .then(() => predictionExposure.init({ installType: rankingDiagnosticsInstallType }))
    .catch(error => {
        globalThis.TabtopiaLogger.warn("[PredictionExposure] initialization failed; predictions stay hidden", error);
        return null;
    });
const revisitStudy = new RevisitStudy(chrome.storage.local, {
    isEnabled: () => rankingDiagnostics.isEnabled(),
    digest: async identity => (await revisitReady)?.digest(identity)
});
const bookmarkIntentStudy = new BookmarkIntentStudy(chrome.storage.local, {
    isEnabled: () => rankingDiagnostics.isEnabled(),
    digest: async identity => (await revisitReady)?.digest(identity)
});
let bookmarkIntentDirty = true;
let bookmarkIntentSync = null;
let bookmarkIntentRevision = 0;
function syncBookmarkIntentStudy() {
    if (!rankingDiagnostics.isEnabled()) return Promise.resolve(false);
    if (bookmarkIntentSync) return bookmarkIntentSync;
    if (!bookmarkIntentDirty) return Promise.resolve(true);
    bookmarkIntentDirty = false;
    const revision = bookmarkIntentRevision;
    bookmarkIntentSync = chrome.bookmarks.getTree().then(tree => revision === bookmarkIntentRevision
        ? bookmarkIntentStudy.syncBookmarks(tree) : false)
        .catch(error => {
            bookmarkIntentDirty = true;
            globalThis.TabtopiaLogger.warn("[BookmarkIntent] inventory refresh failed", error);
            return false;
        })
        .finally(() => { bookmarkIntentSync = null; });
    return bookmarkIntentSync;
}
for (const event of [chrome.bookmarks.onCreated, chrome.bookmarks.onRemoved, chrome.bookmarks.onChanged, chrome.bookmarks.onMoved]) {
    event.addListener(() => { bookmarkIntentDirty = true; refreshHomeRecommendationFocus(); });
}
const homeContextDiagnostics = new HomeContextDiagnostics(chrome.storage.local, chrome.storage.session, {
    isEnabled: () => rankingDiagnostics.isEnabled()
});

const homeRecommendationStore = new HomeRecommendationStore(chrome.storage.local, chrome.storage.session, {
    isEnabled: () => rankingDiagnostics.isEnabled(),
    digest: async identity => (await revisitReady)?.digest(identity),
    identityForUrl: recommendationIdentity
});
let homeRecommendationTimer = null;
let homeRecommendationFocusRevision = 0;

function cancelHomeRecommendationTimer() {
    homeRecommendationFocusRevision += 1;
    clearTimeout(homeRecommendationTimer);
    homeRecommendationTimer = null;
}

// The existing tab/window listeners own focus. One bounded timeout checks a
// selected recommendation after ten seconds and saved intent after thirty;
// a single timeout targets the next threshold, with no continuous polling.
function refreshHomeRecommendationFocus() {
    cancelHomeRecommendationTimer();
    const revision = homeRecommendationFocusRevision;
    (async () => {
        await rankingDiagnosticsReady;
        if (!rankingDiagnostics.isEnabled()) return;
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const window = tab ? await chrome.windows.get(tab.windowId) : null;
        if (revision !== homeRecommendationFocusRevision) return;
        const access = tab && window?.focused && !tab.incognito
            ? { tabId: tab.id, url: tab.url, focused: true } : null;
        await syncBookmarkIntentStudy();
        if (revision !== homeRecommendationFocusRevision) return;
        const [pending, bookmarkPending] = await Promise.all([
            homeRecommendationStore.updateFocus(access), bookmarkIntentStudy.updateFocus(access)
        ]);
        if (revision !== homeRecommendationFocusRevision || !rankingDiagnostics.isEnabled()) return;
        const waits = [pending?.remainingMs, bookmarkPending?.remainingMs].filter(ms => ms > 0);
        if (waits.length) {
            homeRecommendationTimer = setTimeout(refreshHomeRecommendationFocus, Math.min(...waits) + 25);
        }
    })().catch(error => globalThis.TabtopiaLogger?.warn("[HomeRecommendation] foreground observation failed", error));
}

const OMNIBOX_RESULT_LIMIT = 5;
const REVISIT_QUALIFICATION_MS = 2000;
const HABIT_HISTORY_CANDIDATE_LIMIT = 128;
let revisitQualificationTimer = null;
const closeActivations = new CloseActivationTracker();
const pendingRevisitOrigins = new Map();
let omniboxSessionId = 0;
let omniboxSnapshot = null;
let omniboxSnapshotDirty = true;
let omniboxLastResults = [];
let omniboxLastInteraction = null;
// One arm per omnibox session. `omniboxPrediction` is set while the shown
// suggestions are the empty-query prediction list, and cleared once typing
// replaces them with lexical matches.
let omniboxArm = null;
let omniboxPrediction = null;
let omniboxPredictionImpressed = false;

async function initializeRankingDiagnostics() {
    try {
        const self = await chrome.management.getSelf();
        rankingDiagnosticsInstallType = self?.installType || rankingDiagnosticsInstallType;
    } catch (error) {
        globalThis.TabtopiaLogger.warn("[RankingDiagnostics] install type unavailable; defaulting off", error);
    }
    return rankingDiagnostics.init({ installType: rankingDiagnosticsInstallType });
}

// Let the MCP bridge daemon read an open tab's DOM on demand (get_tab_content).
// Exact-URL match only: the tool's contract is "fails gracefully if the tab is
// not open", and extractTabContentInWorker's same-domain fallback would instead
// silently return ANOTHER tab's content stamped with the requested URL. The
// throw surfaces to the daemon as { success:false, error:"tab not open" }.
// Read-only — no navigation, no reload.
setRequestHandler(async (url, { view = "text" } = {}) => {
    if (!["text", "outline", "interactive"].includes(view)) {
        throw new Error("view must be text, outline, or interactive");
    }
    // tabs.query({ url }) uses match patterns, not exact URLs: fragments do
    // not match and literal '*' characters act as wildcards.
    const tab = (await chrome.tabs.query({})).find(candidate => candidate.url === url);
    if (!tab) throw new Error("tab not open");
    const content = view === "text"
        ? await extractTabContentInWorker(url, { exactOnly: true })
        : await extractStructuredTabView(tab.id, view);
    return { url, title: tab.title || "", view, content, method: "background-worker" };
});

chrome.runtime.onInstalled.addListener(() => {
    globalThis.TabtopiaLogger.debug("[Tabtopia] installed successfully.");
    // Initialize current active tab tracking for dwell time calculations
    storageRepairReady.finally(initializeActiveTabTracking);
});

storageRepairReady.finally(loadStateFromStorage);
storageRepairReady.finally(initializeActiveTabTracking);

// Warm the shared Graph/Sessions/Stars history snapshot without delaying the
// new-tab document. storage.session survives service-worker suspension, so the
// first visit to each secondary view does not reopen the profile's History DB.
refreshRecentHistoryCache().catch(error => {
    globalThis.TabtopiaLogger.warn("[HistoryCache] background prewarm failed", error);
});

// Set up periodic state saving to ensure data persistence
setInterval(() => {
    saveStateToStorage();
}, 30000); // Save every 30 seconds

// Handle browser suspend/resume events
chrome.runtime.onSuspend.addListener(() => {
    globalThis.TabtopiaLogger.debug("[DwellTime] Browser suspending, saving last active state");
    revisitReady.then(store => store?.flush()).catch(() => {});
    // Save the last active state when the browser is closing
    if (browserState.lastActive) {
        // Calculate final dwell time for the currently active tab
        const dwellTimeMs = Date.now() - browserState.lastActive.timestamp;
        if (dwellTimeMs > 500) {
            const tabId = browserState.lastActive.tabId;
            const tabData = browserState.tabs.get(tabId);

            if (tabData && tabData.url) {
                globalThis.TabtopiaLogger.debug(`[DwellTime] Saving final dwell time for tab ${tabId}: ${dwellTimeMs}ms`);

                // Update the tab history with the final dwell time
                const history = browserState.tabHistory.get(tabId) || [];
                if (history.length > 0) {
                    history[0].dwellTimeMs = (history[0].dwellTimeMs || 0) + dwellTimeMs;
                    history[0].dwellTimeUpdated = Date.now();
                    browserState.tabHistory.set(tabId, history);
                }
            }
        }

        // Store last active data for potential restoration
        chrome.storage.local.set({
            lastActiveTab: {
                tabId: browserState.lastActive.tabId,
                url: browserState.tabs.get(browserState.lastActive.tabId)?.url || "",
                timestamp: Date.now()
            }
        });
    }
});

// Handle browser resume
chrome.runtime.onStartup.addListener(() => {
    globalThis.TabtopiaLogger.debug("[DwellTime] Browser starting up, checking for previous session");

    // Try to restore last active tab information
    chrome.storage.local.get(["lastActiveTab"], (result) => {
        if (result.lastActiveTab) {
            globalThis.TabtopiaLogger.debug("[DwellTime] Found previous session data:", result.lastActiveTab);

            // Set a reasonable timestamp for the new session
            const previousData = result.lastActiveTab;
            const currentTime = Date.now();

            // We'll only try to match by URL since tab IDs will have changed
            chrome.tabs.query({}, (tabs) => {
                for (const tab of tabs) {
                    if (tab.url === previousData.url) {
                        globalThis.TabtopiaLogger.debug("[DwellTime] Found matching tab for previous session:", tab.id);
                        // Initialize tracking with this tab
                        browserState.lastActive = {
                            tabId: tab.id,
                            windowId: tab.windowId,
                            timestamp: currentTime
                        };
                        break;
                    }
                }
            });
        }
    });
});

/**
 * Audio tracking functions
 * Tracks audio playback duration per tab regardless of focus
 */

/**
 * Update audio tracking for a tab when audio state changes
 * @param {number} tabId - Tab ID
 * @param {boolean} isAudible - Whether audio is currently playing
 */
function updateAudioTracking(tabId, isAudible) {
    const currentTime = Date.now();
    let audioData = browserState.tabAudioTracking.get(tabId) || {
        totalAudioDuration: 0,
        isCurrentlyAudible: false,
        audioStartTime: null
    };

    globalThis.TabtopiaLogger.debug(`[AudioTracking] Tab ${tabId} audio state changed: ${audioData.isCurrentlyAudible} -> ${isAudible}`);

    if (isAudible && !audioData.isCurrentlyAudible) {
        // Audio started playing
        audioData.isCurrentlyAudible = true;
        audioData.audioStartTime = currentTime;
        globalThis.TabtopiaLogger.debug(`[AudioTracking] Audio started for tab ${tabId}`);
    } else if (!isAudible && audioData.isCurrentlyAudible) {
        // Audio stopped playing
        if (audioData.audioStartTime) {
            const duration = currentTime - audioData.audioStartTime;
            audioData.totalAudioDuration += duration;
            globalThis.TabtopiaLogger.debug(`[AudioTracking] Audio stopped for tab ${tabId}, session duration: ${duration}ms, total: ${audioData.totalAudioDuration}ms`);
        }
        audioData.isCurrentlyAudible = false;
        audioData.audioStartTime = null;
    }

    browserState.tabAudioTracking.set(tabId, audioData);

    // Save state to persist audio tracking data
    saveStateToStorage();

    // Broadcast audio tracking update
    sendMessageWithErrorHandling({
        action: "audioTrackingUpdated",
        tabId,
        audioData: {
            totalAudioDuration: audioData.totalAudioDuration,
            isCurrentlyAudible: audioData.isCurrentlyAudible
        }
    });
}

/**
 * Get current audio duration for a tab (including ongoing playback)
 * @param {number} tabId - Tab ID
 * @returns {number} Total audio duration in milliseconds
 */
function getCurrentAudioDuration(tabId) {
    const audioData = browserState.tabAudioTracking.get(tabId);
    if (!audioData) return 0;

    let totalDuration = audioData.totalAudioDuration;

    // If audio is currently playing, include ongoing duration
    if (audioData.isCurrentlyAudible && audioData.audioStartTime) {
        totalDuration += Date.now() - audioData.audioStartTime;
    }

    return totalDuration;
}

/**
 * Initializes tracking of the currently active tab for dwell time calculations
 */
function initializeActiveTabTracking() {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs.length > 0) {
            const activeTab = tabs[0];
            globalThis.TabtopiaLogger.debug("[DwellTime] Initializing active tab tracking with tab:", activeTab.id);

            // Set the currently active tab
            browserState.lastActive = {
                tabId: activeTab.id,
                windowId: activeTab.windowId,
                timestamp: Date.now()
            };
            scheduleQualifiedRevisitAccess(activeTab);
        }
    });
}

/**
 * Navigation deduplication system
 * 
 * Chrome sometimes fires multiple events for the same navigation.
 * This map tracks already processed navigations to prevent duplicate handling.
 * 
 * Format: { "tabId-url-timestamp": { timestamp, handled, type, qualifiers } }
 */
const processedNavigations = new Map();

// Global error handlers to ensure service worker stability
self.addEventListener("error", (event) => {
    globalThis.TabtopiaLogger.error("Uncaught error in service worker:", event.error);
});

self.addEventListener("unhandledrejection", (event) => {
    globalThis.TabtopiaLogger.error("Unhandled promise rejection:", event.reason);
});

/**
 * Browser state cache collections
 * 
 * These structures maintain lightweight references to browser state
 * that can be quickly serialized and sent to visualization components.
 */
let lastClickedLink = null; // Tracks the most recently clicked link for relationship mapping
let tabEdges = new Map(); // Graph edge data connecting related tabs
let tabActivationTimeout = null; // Timeout for debouncing tab activation events

/**
 * Core application state manager
 * 
 * The browserState object is the central data structure that maintains
 * the complete state of all tabs, windows, and their relationships.
 * It uses Maps for O(1) lookups and efficient memory usage.
 * 
 * This is the source of truth for all tab visualizations.
 */
const browserState = {
    tabs: new Map(),              // All tabs by ID with complete metadata
    windows: new Map(),           // Window grouping data with tab references
    tabHistory: new Map(),        // Navigation history sequence per tab
    heroImages: new Map(),        // Hero images by URL
    tabRelationships: new Map(),  // Parent/child and sibling relationships between tabs
    tabActivityLog: new Map(),    // User interaction and time-spent data
    tabAudioTracking: new Map(),  // Audio playback duration tracking per tab
    lastActive: null,             // Tracks the currently active tab for dwell time calculations
    listeners: [],                // State change subscribers

    /**
     * Notifies all registered listeners about state changes
     * This enables reactive UI updates without polling
     * 
     * @param {string} changeType - Category of state change (tab, window, etc)
     * @param {Object} data - Relevant change details
     */
    notifyChange(changeType, data) {
        globalThis.TabtopiaLogger.debug(`State change: ${changeType}`, data);
        this.listeners.forEach(listener => {
            try {
                listener(changeType, data);
            } catch (error) {
                globalThis.TabtopiaLogger.error("Error in state listener:", error);
            }
        });
    },

    /**
     * Registers a callback for state changes with automatic cleanup
     * Returns an unsubscribe function to prevent memory leaks
     * 
     * @param {Function} callback - Function to call on state changes
     * @return {Function} Unsubscribe function to remove the listener
     */
    subscribe(callback) {
        this.listeners.push(callback);
        return () => {
            this.listeners = this.listeners.filter(cb => cb !== callback);
        };
    },

    /**
     * Retrieves complete tab data with related information
     * Combines core tab data with history and relationship context
     * 
     * @param {number} tabId - Chrome tab ID to fetch
     * @return {Object|null} Comprehensive tab data or null if not found
     */
    getTabData(tabId) {
        const tab = this.tabs.get(tabId);
        if (!tab) return null;

        return {
            ...tab,
            history: this.tabHistory.get(tabId) || [],
            relationship: this.tabRelationships.get(tabId),
            activity: this.tabActivityLog.get(tabId)
        };
    }
};

/**
 * Activity tracking configuration constants
 * 
 * These thresholds determine how tab activity time is calculated
 * and when tabs are considered active vs idle
 */
const TAB_ACTIVITY = {
    ACTIVE_THRESHOLD: 1000,    // Min milliseconds to count as active time (prevents counting quick tab switches)
    IDLE_THRESHOLD: 300000,    // Time without interaction to consider tab idle (5 minutes)
    UPDATE_INTERVAL: 5000      // How often to update active tab time counters
};
const MAX_TAB_HISTORY_ENTRIES = 50;
const MAX_ACTIVITY_EVENTS = 48;
const MAX_ACTIVITY_NAVIGATIONS = 48;
const MAX_RELATIONSHIP_CHILDREN = 24;

function appendBounded(list, value, limit) {
    if (!Array.isArray(list)) return;
    list.push(value);
    const overflow = list.length - Math.max(0, limit);
    if (overflow > 0) list.splice(0, overflow);
}

function prependBounded(list, value, limit) {
    if (!Array.isArray(list)) return;
    list.unshift(value);
    const safeLimit = Math.max(0, limit);
    if (list.length > safeLimit) list.splice(safeLimit);
}

/**
 * Record an activation only after it remains the focused tab for long enough
 * to count as an intentional access. Incognito activity is intentionally not
 * persisted by the MVP.
 */
function scheduleQualifiedRevisitAccess(tab, previousUrl = "") {
    if (revisitQualificationTimer) clearTimeout(revisitQualificationTimer);
    if (!tab?.id || !tab.url || tab.incognito) return;

    const expectedTabId = tab.id;
    const expectedUrl = tab.url;
    revisitQualificationTimer = setTimeout(async () => {
        revisitQualificationTimer = null;
        try {
            const currentTab = await chrome.tabs.get(expectedTabId);
            if (!currentTab.active || currentTab.url !== expectedUrl) return;
            const currentWindow = await chrome.windows.get(currentTab.windowId);
            if (!currentWindow.focused) return;
            const store = await revisitReady;
            if (!store) return;
            await store.recordAccess(expectedUrl, previousUrl, Date.now());
            pendingRevisitOrigins.delete(expectedTabId);
            omniboxSnapshotDirty = true;
            await rankingDiagnosticsReady;
            if (rankingDiagnostics.isEnabled()) {
                refreshHomeRecommendationFocus();
                const outcomes = await Promise.allSettled([
                    revisitStudy.recordAccess({
                        url: expectedUrl, focused: true, incognito: currentTab.incognito,
                        qualifiedDwellMs: REVISIT_QUALIFICATION_MS
                    }),
                    recordQualifiedActivationDiagnostics(expectedTabId),
                    homeContextDiagnostics.recordQualifiedAccess({
                        url: expectedUrl, tabId: expectedTabId, qualifiedDwellMs: REVISIT_QUALIFICATION_MS
                    })
                ]);
                for (const outcome of outcomes) if (outcome.status === "rejected") {
                    globalThis.TabtopiaLogger.warn("[RevisitStudy] observation failed", outcome.reason);
                }
            }
        } catch (error) {
            // Tabs frequently disappear during the qualification window.
            if (!String(error?.message || error).includes("No tab with id")) {
                globalThis.TabtopiaLogger.warn("[RevisitStore] qualified access failed", error);
            }
        }
    }, REVISIT_QUALIFICATION_MS);
}

function markOmniboxSnapshotDirty() {
    omniboxSnapshotDirty = true;
}

async function refreshOmniboxSnapshot() {
    const windows = await chrome.windows.getAll({ populate: true });
    const tabs = [];
    let currentTab = null;

    for (const window of windows) {
        for (const tab of window.tabs || []) {
            if (tab.incognito || !tab.id || !tab.url || !tab.title) continue;
            tabs.push(tab);
            if (window.focused && tab.active) currentTab = tab;
        }
    }

    let behaviorByTab = new Map();
    const store = await revisitReady;
    if (store) {
        const scores = await store.scoreTabs(tabs, currentTab?.url || "");
        behaviorByTab = new Map(scores.map(score => [score.tabId, score]));
    }

    const hasBayesianEvidence = [...behaviorByTab.values()].some(item => Number.isFinite(item.score));
    const candidates = tabs.map(tab => {
        const activity = browserState.tabActivityLog.get(tab.id) || {};
        const behavior = behaviorByTab.get(tab.id);
        const lastAccessed = tab.lastAccessed || browserState.tabs.get(tab.id)?.lastAccessed || latestFocusTimestamp(activity);
        const fallback = scoreFallbackFrecency(activity, lastAccessed);
        return buildRecallCandidate(tab, {
            totalTimeSpent: activity.totalTimeSpent || 0,
            firstSeen: activity.firstSeen || 0,
            lastAccessed,
            bayesianScore: hasBayesianEvidence ? behavior?.score : fallback,
            frecencyScore: fallback,
            historyScore: behavior?.history,
            pageBayesianScore: behavior?.pageScore,
            domainBayesianScore: behavior?.domainScore,
            hierarchicalBayesianScore: behavior?.hierarchicalScore,
            pageHistoryScore: behavior?.pageHistory,
            domainHistoryScore: behavior?.domainHistory,
            pageContextScore: behavior?.pageContext,
            domainContextScore: behavior?.domainContext,
            pageContextAvailable: behavior?.pageContextAvailable,
            domainContextAvailable: behavior?.domainContextAvailable,
            pageAccessAges: behavior?.pageAccessAges,
            domainAccessAges: behavior?.domainAccessAges,
            source: hasBayesianEvidence ? (behavior?.source || "none") : (Number.isFinite(fallback) ? "frecency" : "none")
        });
    });

    omniboxSnapshot = {
        candidates,
        currentTabId: currentTab?.id || null,
        createdAt: Date.now()
    };
    omniboxSnapshotDirty = false;
    return omniboxSnapshot;
}

function latestFocusTimestamp(activity) {
    const events = Array.isArray(activity?.events) ? activity.events : [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index]?.type === "focus" && Number.isFinite(events[index].timestamp)) {
            return events[index].timestamp;
        }
    }
    return 0;
}

function scoreFallbackFrecency(activity, lastAccessed, now = Date.now()) {
    const accessCount = Array.isArray(activity?.events)
        ? activity.events.filter(event => event?.type === "focus").length
        : 0;
    const dwellSeconds = Math.max(0, Number(activity?.totalTimeSpent || 0) / 1000);
    if (!lastAccessed && accessCount === 0 && dwellSeconds === 0) return Number.NEGATIVE_INFINITY;
    const ageMinutes = Math.max(0, (now - Number(lastAccessed || now)) / 60000);
    return Math.log1p(accessCount) + (0.5 * Math.log1p(dwellSeconds)) - Math.log1p(ageMinutes);
}

async function beginOmniboxSession() {
    omniboxSessionId += 1;
    omniboxLastResults = [];
    omniboxLastInteraction = null;
    resetOmniboxPrediction();
    const exposure = await predictionExposureReady;
    omniboxArm = exposure?.isExposureEnabled() ? assignArm() : null;
    await setOmniboxDefault("Search open tabs with Tabtopia");
    try {
        await refreshOmniboxSnapshot();
    } catch (error) {
        globalThis.TabtopiaLogger.warn("[Omnibox] failed to snapshot open tabs", error);
    }
}

async function handleOmniboxInputChanged(text, suggest) {
    const requestSession = omniboxSessionId;
    const startedAt = performance.now();
    try {
        const snapshot = omniboxSnapshotDirty || !omniboxSnapshot
            ? await refreshOmniboxSnapshot()
            : omniboxSnapshot;
        if (requestSession !== omniboxSessionId) return;

        const parsed = parseSearchQuery(text);
        const filtered = parsed.filters.length > 0;
        let candidates = snapshot.candidates;
        if (filtered) {
            const usesStarred = parsed.filters.some(filter => filter.field === "is" && filter.value === "starred");
            const savedFacts = bookmarkFacts(usesStarred ? await chrome.bookmarks.getTree() : []);
            if (requestSession !== omniboxSessionId) return;
            candidates = candidates.filter(candidate => passesFilters(parsed, {
                title: candidate.title,
                url: candidate.url,
                open: true,
                lastAccessed: candidate.lastAccessed,
                ...savedFacts(candidate.url)
            }));
        }

        const emptyQuery = !filtered && normalizeQuery(text).length === 0;
        const results = emptyQuery && omniboxArm
            ? predictedOmniboxResults(snapshot, omniboxArm.arm)
            : rankTabs(filtered ? parsed.text : text, candidates, {
                limit: OMNIBOX_RESULT_LIMIT,
                currentTabId: snapshot.currentTabId
            });
        if (!emptyQuery && omniboxPrediction) {
            recordOmniboxExposure("refinement");
            omniboxPrediction = null;
        }
        omniboxLastResults = results;
        if (rankingDiagnostics.isEnabled()) {
            omniboxLastInteraction = {
                queryLength: String(text || "").length,
                queryTokenCount: normalizeQuery(text).length,
                candidateCount: results.length,
                latencyMs: performance.now() - startedAt
            };
        }

        if (results.length === 0) {
            await setOmniboxDefault("No matching open tab — keep typing to refine");
            suggest([]);
            return;
        }

        await setOmniboxDefault(text ? "Switch to the best matching open tab" : "Switch to a relevant open tab");
        const nonce = requestSession.toString(36);
        const likelyNext = emptyQuery && omniboxPrediction?.arm === "treatment" && omniboxPrediction.labeled;
        suggest(results.map((result, index) => ({
            content: `tabtopia-tab:${result.tabId}:${nonce}`,
            description: formatOmniboxDescription(result, { likelyNext: likelyNext && index === 0 })
        })));
        if (emptyQuery && omniboxPrediction && !omniboxPredictionImpressed) {
            omniboxPredictionImpressed = true;
            recordOmniboxExposure("impression");
        }
    } catch (error) {
        globalThis.TabtopiaLogger.warn("[Omnibox] ranking failed", error);
        suggest([]);
    }
}

/**
 * Empty-query suggestions for an exposure session. Treatment shows the gated
 * model's order; control keeps today's recall order so the experiment has a
 * comparison after people start reacting to the predictions.
 */
function predictedOmniboxResults(snapshot, arm) {
    const recallOrder = rankTabs("", snapshot.candidates, {
        limit: snapshot.candidates.length,
        currentTabId: snapshot.currentTabId
    });
    const prediction = predictLikelyTabs(snapshot.candidates, { currentTabId: snapshot.currentTabId });
    const results = (arm === "treatment" ? orderByTabIds(recallOrder, prediction.tabIds) : recallOrder)
        .slice(0, OMNIBOX_RESULT_LIMIT);
    omniboxPrediction = { arm, labeled: arm === "treatment" && prediction.labeled };
    return results;
}

function resetOmniboxPrediction() {
    omniboxPrediction = null;
    omniboxPredictionImpressed = false;
}

function recordOmniboxExposure(kind, displayedRank = 0) {
    if (!omniboxPrediction || !omniboxPredictionImpressed || !rankingDiagnostics.isEnabled()) return;
    const entry = { surface: "omnibox", arm: omniboxPrediction.arm, labeled: omniboxPrediction.labeled, displayedRank };
    const write = kind === "impression" ? predictionExposure.recordImpression(entry)
        : kind === "selection" ? predictionExposure.recordSelection(entry)
            : kind === "refinement" ? predictionExposure.recordRefinement(entry)
                : predictionExposure.recordAbandonment(entry);
    write.catch(error => globalThis.TabtopiaLogger.warn("[PredictionExposure] write failed", error));
}

async function likelyTabForHome(homeTabId) {
    const exposure = await predictionExposureReady;
    if (!exposure?.isExposureEnabled()) return { arm: null, likely: null };
    const snapshot = await refreshOmniboxSnapshot();
    const prediction = predictLikelyTabs(snapshot.candidates, { currentTabId: homeTabId });
    const top = snapshot.candidates.find(candidate => candidate.tabId === prediction.tabIds[0]);
    const { arm } = assignArm();
    if (!top) return { arm, likely: null };
    return {
        arm,
        likely: {
            tabId: top.tabId,
            windowId: top.windowId,
            url: top.url,
            title: top.title,
            domain: top.domain,
            labeled: prediction.labeled
        }
    };
}

async function recordHomePredictionExposure(message) {
    const exposure = await predictionExposureReady;
    await rankingDiagnosticsReady;
    if (!exposure?.isExposureEnabled()) return { recorded: false };
    if (message.kind === "skip") {
        return { recorded: rankingDiagnostics.isEnabled() && await exposure.recordSkip({ mode: message.mode, reason: message.reason }) };
    }
    const surface = message.surface === "home-continuation" ? "home-continuation" : "home";
    const entry = { surface, arm: message.arm, labeled: Boolean(message.labeled), displayedRank: Number(message.displayedRank) };
    if (["selection", "header-selection"].includes(message.kind) && Number.isInteger(message.tabId)) {
        exposure.markExposedActivation(message.tabId);
    }
    if (!rankingDiagnostics.isEnabled()) return { recorded: false };
    const recorded = message.kind === "impression" ? await exposure.recordImpression(entry)
        : message.kind === "selection" ? await exposure.recordSelection(entry)
            : message.kind === "header-selection" ? await exposure.recordHeaderSelection(entry)
                : false;
    return { recorded };
}

function formatOmniboxDescription(result, { likelyNext = false } = {}) {
    const title = escapeOmniboxText(result.title || "Untitled tab");
    const details = [
        result.domain,
        formatRelativeAccess(result.lastAccessed),
        result.reason
    ].filter(Boolean).map(escapeOmniboxText).join(" · ");
    return `<match>${likelyNext ? "Likely next" : "Switch"}</match> · ${title} <dim>${details}</dim>`;
}

async function setOmniboxDefault(description) {
    await chrome.omnibox.setDefaultSuggestion({ description: escapeOmniboxText(description) });
}

async function handleOmniboxInputEntered(text) {
    const match = /^tabtopia-tab:(\d+):([a-z0-9]+)$/.exec(String(text || ""));
    const requestedId = match ? Number(match[1]) : omniboxLastResults[0]?.tabId;
    if (!requestedId) return;

    if (rankingDiagnostics.isEnabled() && omniboxLastInteraction) {
        const selectedIndex = omniboxLastResults.findIndex(result => result.tabId === requestedId);
        rankingDiagnostics.record({
            event: "omnibox_selection",
            timestamp: Date.now(),
            modelVersion: "recall-bayes-v1",
            ...omniboxLastInteraction,
            selectedRank: selectedIndex >= 0 ? selectedIndex + 1 : 0
        });
    }
    omniboxLastInteraction = null;
    if (omniboxPrediction) {
        const shownIndex = omniboxLastResults.findIndex(result => result.tabId === requestedId);
        if (shownIndex >= 0) {
            recordOmniboxExposure("selection", shownIndex + 1);
            predictionExposure.markExposedActivation(requestedId);
        }
    }
    resetOmniboxPrediction();

    try {
        const [origin] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = await chrome.tabs.get(requestedId);
        await chrome.windows.update(tab.windowId, { focused: true });
        await chrome.tabs.update(requestedId, { active: true });
        scheduleQualifiedRevisitAccess(tab, origin?.url || "");
    } catch (error) {
        globalThis.TabtopiaLogger.warn("[Omnibox] selected tab is no longer available", error);
        markOmniboxSnapshotDirty();
    }
}

chrome.omnibox.onInputStarted.addListener(() => {
    beginOmniboxSession().catch(error => globalThis.TabtopiaLogger.warn("[Omnibox] input start failed", error));
});
chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    handleOmniboxInputChanged(text, suggest);
});
chrome.omnibox.onInputEntered.addListener(text => {
    handleOmniboxInputEntered(text);
});
chrome.omnibox.onInputCancelled.addListener(() => {
    if (rankingDiagnostics.isEnabled() && omniboxLastInteraction) {
        rankingDiagnostics.record({
            event: "omnibox_abandonment",
            timestamp: Date.now(),
            modelVersion: "recall-bayes-v1",
            ...omniboxLastInteraction
        });
    }
    if (omniboxPrediction) recordOmniboxExposure("abandonment");
    resetOmniboxPrediction();
    omniboxSessionId += 1;
    omniboxLastResults = [];
    omniboxLastInteraction = null;
});

async function recordQualifiedActivationDiagnostics(actualTabId) {
    await rankingDiagnosticsReady;
    if (!rankingDiagnostics.isEnabled()) return;

    const snapshot = await refreshOmniboxSnapshot();
    const outcome = await rankingDiagnostics.takePendingPrediction(
        actualTabId,
        REVISIT_QUALIFICATION_MS,
        snapshot.candidates.map(candidate => candidate.tabId),
        Date.now(),
        {
            exposed: predictionExposure.consumeExposedActivation(actualTabId),
            activatedByClose: (source, actual) => closeActivations.activatedByClose(source, actual)
        }
    );
    if (outcome) rankingDiagnostics.record(outcome);

    const predictionStartedAt = performance.now();
    const prediction = buildShadowPredictions(snapshot.candidates, {
        currentTabId: snapshot.currentTabId
    });
    const latencyMs = performance.now() - predictionStartedAt;
    // Captured after the latency clock stops so replay logging never shows up
    // in the study's prediction-latency figure.
    const replay = captureReplayFeatures(snapshot.candidates, prediction, { now: Date.now() });
    await rankingDiagnostics.setPendingPrediction({ ...prediction, latencyMs, replay });
}

/**
 * Navigation sequence tracker
 * 
 * Maps tab IDs to arrays of navigation events for that tab
 * Enables back/forward detection and navigation classification
 */
const navigationEvents = new Map();

/**
 * Favicon queue system
 * 
 * Manages efficient favicon fetching with intelligent retries.
 * Implements progressive backoff for failed requests and
 * batch processing to reduce browser API load.
 * 
 * Key features:
 * - Prioritized processing (critical favicons first)
 * - Automatic retries with exponential backoff
 * - Batch processing for performance
 * - Special URL handling
 */
const faviconQueue = {
    pending: new Map(),  // Map of tabId -> {url, attempts, lastCheck, priority}
    processing: false,   // Whether queue is currently being processed

    /**
     * Add a favicon check to the queue with optional priority
     * 
     * @param {number} tabId - Tab ID to check favicon for
     * @param {string} url - URL to fetch favicon for
     * @param {string} priority - 'normal' or 'high' priority
     */
    enqueue(tabId, url, priority = "normal") {
        // Skip special URLs that can't use chrome://favicon
        if (url.startsWith("chrome://") || url.startsWith("file://") ||
            url.startsWith("about:") || !url) {
            return;
        }

        // Update existing entry or add new one
        const existing = this.pending.get(tabId);
        if (existing && existing.url === url) {
            // Don't reset attempts if already in queue
            existing.priority = priority === "high" ? "high" : existing.priority;
            this.pending.set(tabId, existing);
        } else {
            // New entry
            this.pending.set(tabId, {
                url,
                attempts: 0,
                lastCheck: 0,
                priority
            });
        }

        // Start processing if not already running
        if (!this.processing) {
            this.processQueue();
        }
    },

    /**
     * Process the favicon queue in prioritized batches
     * 
     * Processes favicons in order of:
     * 1. High priority items first
     * 2. Then by time since last check (oldest first)
     * 
     * Uses batching to limit Chrome API load and improve performance
     */
    processQueue() {
        if (this.pending.size === 0) {
            this.processing = false;
            return;
        }

        this.processing = true;

        // Sort queue by priority and time since last check
        const entries = Array.from(this.pending.entries())
            .sort(([, a], [, b]) => {
                // High priority first
                if (a.priority === "high" && b.priority !== "high") return -1;
                if (a.priority !== "high" && b.priority === "high") return 1;
                // Then by time since last check
                return (a.lastCheck - b.lastCheck);
            });

        // Process first batch of up to 5 entries
        const batch = entries.slice(0, 5);

        // Remove processed entries from pending queue
        batch.forEach(([tabId]) => this.pending.delete(tabId));

        // Process batch
        Promise.all(batch.map(([tabId, item]) => this.checkFavicon(tabId, item)))
            .finally(() => {
                // Schedule next batch after a short delay
                setTimeout(() => this.processQueue(), 50);
            });
    },

    /**
     * Check favicon for a specific tab with progressive retry logic
     * 
     * Implements smart detection and fallback mechanisms:
     * 1. Try to get favicon directly from tab
     * 2. If missing, retry with progressive backoff
     * 3. After 3 attempts, use Chrome's favicon service as fallback
     * 4. Send notifications when favicon is found
     * 
     * @param {number} tabId - Tab ID to check
     * @param {Object} item - Queue item with URL and attempt data
     */
    async checkFavicon(tabId, item) {
        const { url, attempts } = item;

        try {
            // Mark as checked
            item.lastCheck = Date.now();
            item.attempts++;

            // Get tab info
            const tab = await new Promise(resolve => {
                chrome.tabs.get(tabId, tab => {
                    if (chrome.runtime.lastError) {
                        resolve(null);
                    } else {
                        resolve(tab);
                    }
                });
            });

            // Tab doesn't exist anymore or URL changed
            if (!tab || tab.url !== url) {
                return;
            }

            // Tab already has favicon
            if (tab.favIconUrl) {
                updateTabMetadata(tabId, { favIconUrl: tab.favIconUrl });

                // Explicit notification
                sendMessageWithErrorHandling({
                    action: "explicitFaviconUpdate",
                    tabId,
                    favIconUrl: tab.favIconUrl,
                    timestamp: Date.now()
                });
                return;
            }

            // If no favicon after 3 attempts, use fallback
            if (attempts >= 3) {
                const fallbackFavicon = `chrome://favicon/size/16@1x/${encodeURIComponent(url)}`;
                updateTabMetadata(tabId, { favIconUrl: fallbackFavicon });

                // Notify about fallback favicon
                sendMessageWithErrorHandling({
                    action: "explicitFaviconUpdate",
                    tabId,
                    favIconUrl: fallbackFavicon,
                    timestamp: Date.now()
                });
                return;
            }

            // Requeue with progressive backoff if favicon still missing
            // Exponential backoff with 1.5x multiplier (500ms → 750ms → 1125ms...)
            const delay = Math.min(500 * Math.pow(1.5, attempts), 3000);
            setTimeout(() => {
                this.pending.set(tabId, item);
                if (!this.processing) {
                    this.processQueue();
                }
            }, delay);

        } catch (error) {
            globalThis.TabtopiaLogger.error("Error checking favicon:", error);
        }
    }
};

/**
 * Centralized event dispatcher for UI notifications
 * @param {string} eventType - Type of event
 * @param {Object} data - Event data payload
 */
// eslint-disable-next-line no-unused-vars
function dispatchTabEvent(eventType, data) {
    sendMessageWithErrorHandling({
        action: eventType,
        data: data,
        timestamp: Date.now()
    });
}

/**
 * Clean and normalize tab data for messaging and storage
 * @param {Object} tab - Chrome tab object
 * @return {Object|null} Sanitized tab data or null if invalid
 */
function sanitizeTabData(tab) {
    if (!tab || !tab.id) {
        globalThis.TabtopiaLogger.warn("Invalid tab data:", tab);
        return null;
    }

    // Get existing audio tracking data
    const audioData = browserState.tabAudioTracking.get(tab.id) || {
        totalAudioDuration: 0,
        isCurrentlyAudible: false,
        audioStartTime: null
    };

    return {
        id: tab.id,
        windowId: tab.windowId,
        title: tab.title || "Untitled",
        url: tab.url || "",
        favIconUrl: tab.favIconUrl,
        active: tab.active,
        audible: tab.audible || false,
        mutedInfo: tab.mutedInfo,
        lastAccessed: Date.now(),
        timeSpent: browserState.tabs.get(tab.id)?.timeSpent || 0,
        totalAudioDuration: audioData.totalAudioDuration
    };
}

/**
 * Find tab by ID with error handling
 * @param {number} tabId - Chrome tab ID
 * @return {Promise<Object|null>} Tab object or null if not found
 */
function findTabById(tabId) {
    return new Promise((resolve) => {
        chrome.tabs.get(tabId, (tab) => {
            if (chrome.runtime.lastError) {
                globalThis.TabtopiaLogger.debug(`Tab ${tabId} not found:`, chrome.runtime.lastError);
                resolve(null);
            } else {
                globalThis.TabtopiaLogger.debug("Found tab:", tab);
                resolve(tab);
            }
        });
    });
}

/**
 * Updates the graph with a new edge representing a tab relationship
 * Creates bidirectional references to track parent-child relationships
 * @param {Object} edge - Edge data with source and target tabs
 */
async function updateGraphWithNewEdge(edge) {
    globalThis.TabtopiaLogger.debug("Creating new edge:", edge);

    try {
        const sourceTab = await findTabById(edge.source);
        const targetTab = await findTabById(edge.target);

        if (sourceTab && targetTab) {
            // Enhanced relationship model with detailed navigation metadata
            browserState.tabRelationships.set(targetTab.id, {
                referringTabId: sourceTab.id,
                referringURL: sourceTab.url,
                timestamp: Date.now(),
                transitionType: edge.transitionType || "unknown",
                transitionQualifiers: edge.transitionQualifiers || [],
                linkText: edge.linkText || null,
                isFormSubmission: edge.isFormSubmission || false,
                previousTab: browserState.lastActive?.tabId !== sourceTab.id ? browserState.lastActive?.tabId : null,
                interactionData: edge.interactionData || null
            });

            // Store bidirectional reference - also track this on source tab
            const sourceRelationships = browserState.tabRelationships.get(sourceTab.id) || {};
            if (!sourceRelationships.childTabs) {
                sourceRelationships.childTabs = [];
            }
            appendBounded(sourceRelationships.childTabs, {
                tabId: targetTab.id,
                url: targetTab.url,
                timestamp: Date.now(),
                transitionType: edge.transitionType
            }, MAX_RELATIONSHIP_CHILDREN);
            browserState.tabRelationships.set(sourceTab.id, sourceRelationships);

            // Save state to persist relationship data
            saveStateToStorage();

            globalThis.TabtopiaLogger.debug("Added enhanced tab relationship:", browserState.tabRelationships.get(targetTab.id));
        }
    } catch (error) {
        globalThis.TabtopiaLogger.error("Error creating edge:", error);
    }
}

/**
 * Update tab activity time tracking
 * Records time spent in each tab for analytics
 * @param {number} tabId - Tab ID to update
 * @param {boolean} isActive - Whether tab is currently active
 */
function updateTabActivity(tabId, isActive) {
    globalThis.TabtopiaLogger.debug("Updating tab timespent", tabId);
    const now = Date.now();
    const activity = browserState.tabActivityLog.get(tabId) || {
        totalTimeSpent: 0,
        firstSeen: now,
        lastTouch: null
    };

    if (isActive) {
        if (activity.lastTouch) {
            const timeSpent = now - activity.lastTouch;
            // Only count if above threshold to avoid counting quick tab switches
            if (timeSpent > TAB_ACTIVITY.ACTIVE_THRESHOLD) {
                activity.totalTimeSpent += timeSpent;
            }
        }
        activity.lastTouch = now;
    }

    browserState.tabActivityLog.set(tabId, activity);

    // Save state to persist activity data
    saveStateToStorage();
}

/**
 * Get standard favicon URL for a given page URL
 * Uses Chrome's built-in favicon service
 * @param {string} url - Page URL to get favicon for
 * @return {string} Chrome favicon service URL
 */
function getFaviconUrl(url) {
    return `chrome://favicon/size/16@1x/${url}`;
}

// Listen for history changes
chrome.history.onVisited.addListener((result) => {
    clearRecentHistoryCache().catch(error => {
        globalThis.TabtopiaLogger.warn("[HistoryCache] visit invalidation failed", error);
    });
    // Add favicon information
    const faviconUrl = getFaviconUrl(result.url);
    globalThis.TabtopiaLogger.debug(`New history entry: ${result.url} with favicon: ${faviconUrl}`);
    // Broadcast the new history entry to any listening tabs
    sendMessageWithErrorHandling({
        type: "newHistoryEntry",
        data: {
            url: result.url,
            faviconUrl: faviconUrl,
            timestamp: new Date().getTime()
        }
    });
});

chrome.history.onVisitRemoved.addListener((removed) => {
    clearRecentHistoryCache().catch(error => {
        globalThis.TabtopiaLogger.warn("[HistoryCache] removal invalidation failed", error);
    });
    markOmniboxSnapshotDirty();
    const awaitingRestore = pendingStartupHistoryRemovals !== null;
    if (awaitingRestore) pendingStartupHistoryRemovals.push(removed);
    applyHistoryDeletion(removed);
    if (!awaitingRestore) persistStateNow().catch(error => {
        globalThis.TabtopiaLogger.warn("[History] telemetry deletion persistence failed", error);
    });

    // A full History clear is an explicit user deletion boundary. Partial URL
    // removal already removes those destinations from the enumerable Chrome
    // History candidate pool without requiring reversible lookup in the
    // HMAC-backed qualified-access store.
    if (removed?.allHistory) {
        bookmarkIntentRevision += 1;
        bookmarkIntentStudy.clear().catch(error => globalThis.TabtopiaLogger.warn("[BookmarkIntent] history clear failed", error));
        bookmarkIntentDirty = true;
        revisitStudy.clear().catch(error => globalThis.TabtopiaLogger.warn("[RevisitStudy] history clear failed", error));
        revisitReady
            .then(store => store?.clear())
            .catch(error => globalThis.TabtopiaLogger.warn("[RevisitStore] history clear failed", error));
    }
});

function applyHistoryDeletion(removed) {
    const cleaned = purgeDeletedHistory(browserState, removed);
    browserState.tabHistory = cleaned.tabHistory;
    browserState.tabActivityLog = cleaned.tabActivityLog;
    browserState.tabRelationships = cleaned.tabRelationships;
}

function finishHistoryDeletionRestore() {
    const removals = pendingStartupHistoryRemovals || [];
    pendingStartupHistoryRemovals = null;
    for (const removed of removals) applyHistoryDeletion(removed);
    if (removals.length) persistStateNow().catch(error => {
        globalThis.TabtopiaLogger.warn("[History] startup deletion persistence failed", error);
    });
}

/**
 * Handle tab activation with optimized event flow
 * Uses debouncing to reduce unnecessary processing
 */
chrome.tabs.onActivated.addListener(async (activeInfo) => {
    closeActivations.noteActivated(activeInfo.tabId);
    refreshHomeRecommendationFocus();
    try {
        // Store previous active tab for dwell time tracking
        const previousTabId = browserState.lastActive?.tabId;
        const previousTabTimestamp = browserState.lastActive?.timestamp;
        const previousUrl = await resolveActivationOrigin(
            previousTabId,
            browserState.tabs,
            tabId => chrome.tabs.get(tabId)
        );

        try {
            const activatedTab = await chrome.tabs.get(activeInfo.tabId);
            scheduleQualifiedRevisitAccess(activatedTab, previousUrl);
        } catch (error) {
            globalThis.TabtopiaLogger.warn("[RevisitStore] could not inspect activated tab", error);
        }
        markOmniboxSnapshotDirty();

        // If there was a previously active tab, calculate dwell time and update
        if (previousTabId && previousTabTimestamp) {
            const dwellTimeMs = Date.now() - previousTabTimestamp;

            // Only update if dwell time is significant (> 500ms)
            if (dwellTimeMs > 500) {
                globalThis.TabtopiaLogger.debug(`[DwellTime] Tab ${previousTabId} was active for ${dwellTimeMs}ms`);

                // Get the URL of the previously active tab
                const prevTabData = browserState.tabs.get(previousTabId);
                if (prevTabData && prevTabData.url) {
                    // Update the tab history with the dwell time
                    const history = browserState.tabHistory.get(previousTabId) || [];
                    if (history.length > 0) {
                        // Update the most recent navigation entry
                        const mostRecentEntry = history[0];
                        const updatedEntry = {
                            ...mostRecentEntry,
                            dwellTimeMs: dwellTimeMs,
                            dwellTimeUpdated: Date.now()
                        };

                        // Replace the entry
                        history[0] = updatedEntry;
                        browserState.tabHistory.set(previousTabId, history);

                        // Save state to persist dwell time data
                        saveStateToStorage();

                        // Broadcast the dwell time update
                        sendMessageWithErrorHandling({
                            action: "dwellTimeUpdated",
                            tabId: previousTabId,
                            url: mostRecentEntry.url,
                            dwellTimeMs: dwellTimeMs,
                            timestamp: Date.now()
                        });
                    }
                }
            }
        }

        // Update the lastActive tracking
        browserState.lastActive = {
            tabId: activeInfo.tabId,
            windowId: activeInfo.windowId,
            timestamp: Date.now()
        };

        // Track active time immediately
        updateTabActivity(activeInfo.tabId, true);

        // Record tab focus event
        const focusEvent = {
            timestamp: Date.now(),
            type: "focus"
        };

        // Update or initialize tab activity log
        const activityLog = browserState.tabActivityLog.get(activeInfo.tabId) || {
            totalTimeSpent: 0,
            firstSeen: Date.now(),
            lastTouch: null,
            events: []
        };

        // Ensure events array exists
        if (!activityLog.events) {
            activityLog.events = [];
        }

        // Add the focus event to the events array
        appendBounded(activityLog.events, focusEvent, MAX_ACTIVITY_EVENTS);
        browserState.tabActivityLog.set(activeInfo.tabId, activityLog);

        // Log for debugging
        globalThis.TabtopiaLogger.debug(`Tab ${activeInfo.tabId} focus event recorded in background at ${new Date().toISOString()}`);

        // Notify all tabs about this focus event
        sendMessageWithRateLimit({
            action: "tabFocusEvent",
            tabId: activeInfo.tabId,
            event: focusEvent
        });

        // Quick notification with just tab ID (lightweight)
        sendMessageWithRateLimit({
            type: "tabChanged",
            data: {
                tabId: activeInfo.tabId,
                timestamp: Date.now()
            }
        });

        // Debounce full tab data update to reduce overhead
        // Using global variable instead of window (which doesn't exist in service workers)
        if (typeof tabActivationTimeout !== "undefined") {
            clearTimeout(tabActivationTimeout);
        }

        tabActivationTimeout = setTimeout(() => {
            chrome.tabs.get(activeInfo.tabId, tab => {
                if (chrome.runtime.lastError) return;

                const faviconUrl = getFaviconUrl(tab.url);
                sendMessageWithRateLimit({
                    type: "tabFullyChanged",
                    data: {
                        url: tab.url,
                        faviconUrl: faviconUrl,
                        timestamp: Date.now()
                    }
                });
            });
        }, 250); // Delay full processing for better performance
    } catch (error) {
        globalThis.TabtopiaLogger.error("Error in tab activation handler:", error);
    }
});

/**
 * Process content script updates to tab metadata
 * @param {Object} data - Tab metadata from content script
 * @param {Object} sender - Message sender info
 */
function handleContentUpdate(data, sender) {
    const { tabId, title, url, favIconUrl } = data;

    globalThis.TabtopiaLogger.debug("Processing content update:", {
        tabId,
        title,
        url,
        sender: sender.tab?.id
    });

    // Update internal state
    const tabData = sanitizeTabData({
        id: tabId,
        windowId: sender.tab.windowId,
        title,
        url,
        favIconUrl,
        active: sender.tab.active
    });

    if (tabData) {
        browserState.tabs.set(tabId, tabData);

        // Notify treemap
        sendMessageWithErrorHandling({
            action: "tabUpdated",
            tabId,
            changeInfo: { title, url, favIconUrl },
            tab: tabData
        });

        // Update collection
        const history = browserState.tabHistory.get(tabId) || [];
        prependBounded(history, {
            url,
            title,
            timestamp: Date.now()
        }, MAX_TAB_HISTORY_ENTRIES);
        browserState.tabHistory.set(tabId, history);

        // Broadcast updates
        sendMessageWithErrorHandling({
            action: "tabHistoryUpdated",
            tabId,
            history
        });

        // Broadcast specific dwell time update if available
        const dwellTimeMs = data.dwellTimeMs;
        if (dwellTimeMs) {
            globalThis.TabtopiaLogger.debug(`[DwellTime] Broadcasting dwellTime update for tab ${tabId}, url ${url}: ${dwellTimeMs}ms`);
            sendMessageWithErrorHandling({
                action: "dwellTimeUpdated",
                tabId,
                url,
                dwellTimeMs,
                timestamp: Date.now()
            });
        }
    }
}

/**
 * Detect type of navigation for better classification
 * Identifies back/forward, refresh, and URL bar navigations
 * @param {number} tabId - Tab ID
 * @param {string} url - New URL
 * @param {Object} changeInfo - Change info from Chrome
 * @return {string} Navigation type classification
 */
function detectNavigationType(tabId, url, changeInfo) {
    // First check for history-based navigation
    if (!browserState.tabHistory.has(tabId)) {
        browserState.tabHistory.set(tabId, []);
        return "newNavigation";
    }

    const history = browserState.tabHistory.get(tabId);
    const urlIndex = history.findIndex(entry => entry.url === url);

    // Check if this is a back/forward navigation
    if (urlIndex >= 0) {
        const currentPos = history.findIndex(entry => entry.isCurrent);

        // Already at this position - likely a refresh
        if (urlIndex === currentPos) return "refresh";

        // Back or forward navigation
        return urlIndex < currentPos ? "backNavigation" : "forwardNavigation";
    }

    // Check if this was from a link click (detected by content script)
    const isLinkClick = browserState.recentClicks &&
        browserState.recentClicks[tabId] &&
        (Date.now() - browserState.recentClicks[tabId].timestamp < 2000);

    // If no active link click in past 2 seconds, it's likely URL bar navigation
    if (!isLinkClick && changeInfo.transitionType === "typed") {
        return "urlBarNavigation";
    }

    // Default to new navigation
    return "newNavigation";
}

/**
 * Detect if navigation came from URL bar based on history API
 * @param {string} url - URL being navigated to
 * @param {number} tabId - Tab ID
 * @return {Promise<boolean>} Whether navigation was from URL bar
 */
// eslint-disable-next-line no-unused-vars
function detectURLBarNavigation(url, tabId) {
    return new Promise(resolve => {
        // Look up visit information for this URL
        chrome.history.getVisits({ url }, visits => {
            if (!visits || visits.length === 0) {
                resolve(false);
                return;
            }

            // Get the most recent visit
            const latestVisit = visits[visits.length - 1];

            // Check transition type - "typed" means URL bar input
            const isURLBar = latestVisit.transition === "typed";

            globalThis.TabtopiaLogger.debug("Navigation transition detected:", {
                url,
                tabId,
                transition: latestVisit.transition,
                isURLBar
            });

            resolve(isURLBar);
        });
    });
}

/**
 * Update tab in all window-related data structures
 * @param {Object} tab - Chrome tab object
 */
// eslint-disable-next-line no-unused-vars
function updateTabInWindows(tabData) {
    if (!tabData || !tabData.windowId) return;
    const tabId = tabData.id;

    let windowFound = false;

    // Update in windows collection
    browserState.windows.forEach((windowData, windowId) => {
        if (windowId === tabData.windowId) {
            windowFound = true;
            // Check if tab exists in this window
            const tabIndex = windowData.tabs.indexOf(tabId);
            if (tabIndex < 0) {
                // Add tab to window
                windowData.tabs.push(tabId);
                globalThis.TabtopiaLogger.debug(`Added tab ${tabId} to window ${windowId}`);
            }
        }
    });

    // If window not found, create it
    if (!windowFound) {
        browserState.windows.set(tabData.windowId, {
            id: tabData.windowId,
            tabs: [tabId],
            lastUpdate: Date.now()
        });
        globalThis.TabtopiaLogger.debug(`Created new window ${tabData.windowId} for tab ${tabId}`);
    }
}

/**
 * Handle link context information from content scripts
 * Tracks details about clicked links for correlation with navigation events
 * @param {Object} message - Message with link data
 * @param {Object} sender - Sender information
 */
function handleLinkContext(message, sender) {
    // Create enriched click data with additional context
    const clickTimestamp = Date.now();
    const enrichedData = {
        ...message.data,
        sourceTabId: sender.tab.id,
        sourceWindowId: sender.tab.windowId,
        // Enhanced with more metadata
        linkText: message.data.text || null,
        sourceTitle: sender.tab.title || null,
        sourceUrl: sender.tab.url || null,
        interactionType: message.data.interactionType || "click",
        isFormSubmission: !!message.data.formData,
        formData: message.data.formData || null,
        sourceElementType: message.data.elementType || "link",
        // Add timestamp for better correlation
        clickTimestamp: clickTimestamp,
        // Add context about the link's surrounding text if available
        surroundingText: message.data.surroundingText || null,
        // Store hostname of both source and target for easier domain matching
        sourceDomain: sender.tab.url ? new URL(sender.tab.url).hostname : null,
        targetDomain: message.data.targetUrl ? new URL(message.data.targetUrl).hostname : null
    };

    // Set as lastClickedLink for correlation with new tab creation events
    lastClickedLink = enrichedData;

    // Ensure tabActivityLog entry exists in the canonical object shape
    // (was previously an Array — see loadStateFromStorage for migration handling)
    let activityLog = browserState.tabActivityLog.get(sender.tab.id);
    if (!activityLog || typeof activityLog !== "object" || Array.isArray(activityLog)) {
        const legacyEvents = Array.isArray(activityLog) ? activityLog : [];
        activityLog = {
            totalTimeSpent: 0,
            firstSeen: Date.now(),
            lastTouch: null,
            events: legacyEvents,
            navigations: []
        };
        browserState.tabActivityLog.set(sender.tab.id, activityLog);
    }
    if (!Array.isArray(activityLog.events)) activityLog.events = [];

    // Add a detailed link_interaction event
    const linkEvent = {
        type: "link_interaction",
        timestamp: clickTimestamp,
        data: enrichedData
    };

    appendBounded(activityLog.events, linkEvent, MAX_ACTIVITY_EVENTS);
    globalThis.TabtopiaLogger.debug(`Recorded link interaction in tab ${sender.tab.id}: ${enrichedData.linkText || enrichedData.targetUrl}`);

    // Send this data to any listening components
    sendMessageWithErrorHandling({
        action: "linkInteractionRecorded",
        tabId: sender.tab.id,
        event: linkEvent
    });

    // Clear lastClickedLink reference after 5 seconds if not used
    // This prevents memory leaks while giving enough time for correlation
    setTimeout(() => {
        if (lastClickedLink?.clickTimestamp === clickTimestamp) {
            globalThis.TabtopiaLogger.debug("Clearing unused lastClickedLink reference");
            lastClickedLink = null;
        }
    }, 5000);
}

/**
 * Handle new tab creation and track relationships
 * Links new tabs to their source tabs in the relationship graph
 */
chrome.tabs.onCreated.addListener((tab) => {
    markOmniboxSnapshotDirty();
    // Get the last active tab before this creation
    const previousActiveTab = browserState.lastActive?.tabId;

    if (tab.openerTabId) {
        globalThis.TabtopiaLogger.debug(`Tab created: ${tab.id} (opener: ${tab.openerTabId})`);

        // Record opener relationship in tabRelationships (was a separate onCreated listener)
        chrome.tabs.get(tab.openerTabId, (openerTab) => {
            if (!chrome.runtime.lastError && openerTab) {
                browserState.tabRelationships.set(tab.id, {
                    referringTabId: openerTab.id,
                    referringURL: openerTab.url,
                    timestamp: Date.now(),
                    transitionType: "opener",
                    previousTab: openerTab.id
                });
                const parentRelationships = browserState.tabRelationships.get(openerTab.id) || {};
                if (!parentRelationships.childTabs) {
                    parentRelationships.childTabs = [];
                }
                appendBounded(parentRelationships.childTabs, {
                    tabId: tab.id,
                    url: tab.url || "pending",
                    timestamp: Date.now(),
                    transitionType: "opener"
                }, MAX_RELATIONSHIP_CHILDREN);
                browserState.tabRelationships.set(openerTab.id, parentRelationships);
                saveStateToStorage();
            }
        });

        // Create the opener graph edge
        const edge = {
            source: tab.openerTabId,
            target: tab.id,
            type: "opener",
            timestamp: Date.now(),
        };
        tabEdges.set(`${tab.openerTabId}-${tab.id}`, edge);
        updateGraphWithNewEdge(edge);
        tabsWithOpener.delete(tab.id); // In case content-script opener-tracker also flagged this tab
    } else if (lastClickedLink && tab.pendingUrl === lastClickedLink.targetUrl) {
        // This tab was created from a link click we tracked
        // Determine a more specific context based on the interaction
        let intentContext = "new_tab"; // Default

        if (lastClickedLink.interactionType === "middle_click" || lastClickedLink.interactionType === "ctrl_click") {
            intentContext = "background_reading";
        } else if (lastClickedLink.sourceElementType === "button" && lastClickedLink.linkText?.toLowerCase().includes("sign in")) {
            intentContext = "authentication";
        } else if (lastClickedLink.sourceElementType === "button" &&
            (lastClickedLink.linkText?.toLowerCase().includes("search") ||
                lastClickedLink.linkText?.toLowerCase().includes("find"))) {
            intentContext = "search_action";
        }

        // Detect if this might be a navigational action (menu, navbar, etc.)
        if (lastClickedLink.sourceElementType === "nav" ||
            lastClickedLink.sourceElementType === "menu" ||
            lastClickedLink.sourceUrl === tab.pendingUrl.split("#")[0]) { // Same page but different anchor
            intentContext = "site_navigation";
        }

        // Check if URL seems to be a redirect
        if (lastClickedLink.sourceUrl && tab.pendingUrl &&
            isLikelyRedirect(lastClickedLink.sourceUrl, tab.pendingUrl)) {
            intentContext = "automatic_redirect";
        }

        // Log the detected intent context for debugging
        globalThis.TabtopiaLogger.debug(`[UserIntent] Classified tab creation as '${intentContext}' based on:`, {
            linkText: lastClickedLink.linkText,
            elementType: lastClickedLink.sourceElementType,
            interactionType: lastClickedLink.interactionType,
            redirect: isLikelyRedirect(lastClickedLink.sourceUrl, tab.pendingUrl)
        });

        const edge = {
            source: lastClickedLink.sourceTabId,
            target: tab.id,
            type: "link-click",
            text: lastClickedLink.text,
            linkText: lastClickedLink.linkText,
            sourceUrl: lastClickedLink.sourceUrl,
            targetUrl: tab.pendingUrl,
            timestamp: lastClickedLink.timestamp,
            openContext: intentContext,
            transitionType: "link",
            isFormSubmission: lastClickedLink.isFormSubmission,
            formData: lastClickedLink.formData,
            previousTab: previousActiveTab !== lastClickedLink.sourceTabId ? previousActiveTab : null,
            sourceElementType: lastClickedLink.sourceElementType,
            interactionData: {
                interactionType: lastClickedLink.interactionType,
                sourceTitle: lastClickedLink.sourceTitle
            }
        };

        tabEdges.set(`${lastClickedLink.sourceTabId}-${tab.id}`, edge);
        updateGraphWithNewEdge(edge);
        lastClickedLink = null; // Clear after use
    } else {
        // For tabs created without a detected link click
        // Determine a more specific context based on tab properties
        let intentContext = "user_command"; // Default

        // Analyze how this tab was created
        if (tab.openerTabId && previousActiveTab !== tab.openerTabId) {
            // Tab was opened programmatically by a website
            intentContext = "site_initiated";
        } else if (tab.pendingUrl === "chrome://newtab/" || tab.pendingUrl === "") {
            // Likely opened via keyboard shortcut or new tab button
            intentContext = "explicit_new_tab";
        } else if (tab.pendingUrl && tab.pendingUrl.startsWith("chrome://")) {
            // Browser UI navigation
            intentContext = "browser_ui_navigation";
        } else if (tab.pendingUrl && tab.pendingUrl.includes("extension")) {
            // Extension related
            intentContext = "extension_action";
        }

        // Log the detected intent context for non-link clicks
        globalThis.TabtopiaLogger.debug(`[UserIntent] Classified non-link tab creation as '${intentContext}' based on:`, {
            pendingUrl: tab.pendingUrl || "(empty)",
            openerTabId: tab.openerTabId,
            isChromePage: tab.pendingUrl?.startsWith("chrome://"),
            isExtension: tab.pendingUrl?.includes("extension")
        });

        const edge = {
            target: tab.id,
            type: "new_tab_command",
            timestamp: Date.now(),
            openContext: intentContext,
            transitionType: "generated",
            previousTab: previousActiveTab
        };

        // If we have a last active tab, consider it the source
        if (previousActiveTab) {
            edge.source = previousActiveTab;
            tabEdges.set(`${previousActiveTab}-${tab.id}`, edge);
            updateGraphWithNewEdge(edge);
        }
    }

    sendMessageWithRateLimit({
        action: "tabCreated",
        tab: tab
    });
});

/**
 * Handle new window creation and track relationships
 * Correlates new windows with the link clicks that created them
 */
chrome.windows.onCreated.addListener(async (window) => {
    if (!lastClickedLink) return;

    globalThis.TabtopiaLogger.debug("New window created:", {
        windowId: window.id,
        context: lastClickedLink
    });

    // Wait for the tab to be fully loaded
    const checkTab = async (attempts = 0) => {
        if (attempts > 10) {
            globalThis.TabtopiaLogger.debug("Max attempts reached waiting for window tab");
            return;
        }

        try {
            const [tab] = await chrome.tabs.query({ windowId: window.id });

            if (!tab || (!tab.url && !tab.pendingUrl)) {
                // Wait 100ms and try again
                await new Promise(resolve => setTimeout(resolve, 100));
                return checkTab(attempts + 1);
            }

            const targetUrl = tab.pendingUrl || tab.url;
            if (targetUrl === lastClickedLink.targetUrl) {
                const edge = {
                    source: lastClickedLink.sourceTabId,
                    target: tab.id,
                    type: "link-click",
                    text: lastClickedLink.text,
                    sourceUrl: lastClickedLink.sourceUrl,
                    targetUrl: targetUrl,
                    timestamp: lastClickedLink.timestamp,
                    openContext: "new_window"
                };

                tabEdges.set(`${lastClickedLink.sourceTabId}-${tab.id}`, edge);

                // Update relationships
                browserState.tabRelationships.set(tab.id, {
                    referringTabId: lastClickedLink.sourceTabId,
                    referringURL: lastClickedLink.sourceUrl,
                    timestamp: Date.now()
                });

                // Send update to treemap
                sendMessageWithErrorHandling({
                    action: "tabCreated",
                    tab: {
                        id: tab.id,
                        windowId: window.id,
                        title: tab.title || "New Tab",
                        url: targetUrl,
                        favIconUrl: tab.favIconUrl,
                        active: tab.active,
                        lastAccessed: Date.now(),
                        referringTabId: lastClickedLink.sourceTabId
                    }
                });

                globalThis.TabtopiaLogger.debug("Created edge for new window:", {
                    edge,
                    tab: tab.id,
                    window: window.id
                });

                lastClickedLink = null; // Clear after use
            }
        } catch (error) {
            globalThis.TabtopiaLogger.error("Error checking new window tab:", error);
        }
    };

    await checkTab();
});

/**
 * Handle tab removal and clean up references
 * Ensures no memory leaks from removed tabs
 */
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
    closeActivations.noteClosed(tabId);
    refreshHomeRecommendationFocus();
    markOmniboxSnapshotDirty();
    // The new-tab page writes this key but only removes it while it is open.
    chrome.storage.local.remove(`tab_${tabId}`).catch(() => {});
    globalThis.TabtopiaLogger.debug("Tab being removed:", {
        tabId,
        removeInfo,
        hasState: browserState.tabs.has(tabId)
    });

    // Get tab data before cleanup
    const removedTab = browserState.tabs.get(tabId);
    const tabHistoryData = browserState.tabHistory.get(tabId);
    const relationships = browserState.tabRelationships.get(tabId);

    // Handle any ongoing audio tracking before cleanup
    const audioData = browserState.tabAudioTracking.get(tabId);
    if (audioData && audioData.isCurrentlyAudible && audioData.audioStartTime) {
        // Finalize audio duration for removed tab
        const finalDuration = Date.now() - audioData.audioStartTime;
        audioData.totalAudioDuration += finalDuration;
        audioData.isCurrentlyAudible = false;
        audioData.audioStartTime = null;
        browserState.tabAudioTracking.set(tabId, audioData);
        globalThis.TabtopiaLogger.debug(`[AudioTracking] Finalized audio tracking for removed tab ${tabId}: ${audioData.totalAudioDuration}ms total`);
    }

    // Send removal event with complete data
    sendMessageWithErrorHandling({
        action: "tabRemoved",
        tabId,
        data: {
            tab: removedTab,
            history: tabHistoryData,
            relationships,
            removeInfo,
            timestamp: Date.now()
        }
    });

    // Clean up all references to prevent memory leaks
    browserState.tabs.delete(tabId);
    browserState.tabHistory.delete(tabId);
    browserState.tabActivityLog.delete(tabId);
    browserState.tabAudioTracking.delete(tabId);  // Clean up audio tracking
    navigationEvents.delete(tabId);
    browserState.tabRelationships.delete(tabId);
    browserState.tabHistory.delete(tabId);

    // Clean up any edges where this tab was source or target
    for (const [key, edge] of tabEdges) {
        if (edge.source === tabId || edge.target === tabId) {
            tabEdges.delete(key);
        }
    }

    globalThis.TabtopiaLogger.debug("Tab cleanup complete:", {
        tabId,
        remainingTabs: browserState.tabs.size,
        remainingEdges: tabEdges.size
    });
});

// Track window focus changes for context awareness. Focusing a window whose
// active tab did not change does not emit tabs.onActivated, so record it here.
chrome.windows.onFocusChanged.addListener(async (windowId) => {
    refreshHomeRecommendationFocus();
    markOmniboxSnapshotDirty();
    if (windowId !== chrome.windows.WINDOW_ID_NONE) {
        const previousTabId = browserState.lastActive?.tabId;
        const previousUrl = await resolveActivationOrigin(
            previousTabId,
            browserState.tabs,
            tabId => chrome.tabs.get(tabId)
        );
        try {
            const [tab] = await chrome.tabs.query({ active: true, windowId });
            if (!tab) return;
            // onActivated already scheduled this same tab with the true origin.
            // Do not let the trailing window-focus event replace that origin
            // with a self-transition before the qualification timer fires.
            if (tab.id === previousTabId && revisitQualificationTimer) return;
            browserState.lastActive = {
                tabId: tab.id,
                windowId,
                timestamp: Date.now()
            };
            closeActivations.noteActivated(tab.id);
            scheduleQualifiedRevisitAccess(tab, previousUrl);
        } catch (error) {
            globalThis.TabtopiaLogger.warn("[RevisitStore] window focus lookup failed", error);
        }
    }
});

// Update message sending functions to handle errors properly
// eslint-disable-next-line no-unused-vars
function notifyTreemap(message) {
    try {
        // Check if we have any listeners before sending
        chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }, (contexts) => {
            if (contexts.length > 0) {
                sendMessageWithErrorHandling(message)
                    .then(() => {
                        globalThis.TabtopiaLogger.debug("Message sent successfully:", message.action);
                    })
                    .catch(() => {
                        // Expected when no active listeners
                        globalThis.TabtopiaLogger.debug("No active listeners for message (expected)");
                    });
            }
        });
    } catch (error) {
        globalThis.TabtopiaLogger.error("Error in notifyTreemap:", error);
    }
}

// Add temporary storage for link data
let pendingLinkData = {};

/**
 * Update browser state with navigation events
 * @param {Object} data - Navigation event data
 */
function updateBrowserState(data) {
    // Dispatch the event to browser state via notifyChange
    if (browserState && browserState.notifyChange) {
        browserState.notifyChange("navigation", data);
        globalThis.TabtopiaLogger.debug("Browser state updated with navigation data", data);
    } else {
        globalThis.TabtopiaLogger.warn("browserState.notifyChange not available, skipping update", data);
    }
}

// Add or modify the navigation event listener
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
    // Ignore subframe navigations
    if (details.frameId !== 0) return;

    const linkData = pendingLinkData[details.tabId];
    if (linkData && linkData.href === details.url) {
        globalThis.TabtopiaLogger.debug(`Navigation matched with link data for tab ${details.tabId}`);

        // Update state with combined data
        updateBrowserState({
            type: "LINK_NAVIGATION",
            tabId: details.tabId,
            url: details.url,
            linkText: linkData.text,
            title: linkData.title || "",
            timestamp: linkData.timestamp
        });

        // Clean up after using
        delete pendingLinkData[details.tabId];
    }
});

// Audio state tracking + favicon/metadata/navigation handling are unified in the
// chrome.tabs.onUpdated listener below (previously two separate registrations).

// Update tab metadata without recording a new navigation
function updateTabMetadata(tabId, changes) {
    // Get existing tab data
    const tabData = browserState.tabs.get(tabId);
    if (!tabData) return;

    // Update fields that changed
    let hasChanges = false;

    if (changes.title && changes.title !== tabData.title) {
        tabData.title = changes.title;
        hasChanges = true;

        // NEW CODE: If title updates but no favicon, try to fetch favicon
        // This helps with typed navigation where title comes first
        if (!tabData.favIconUrl && tabData.url) {
            // Schedule a favicon check when we get a title update
            setTimeout(() => {
                chrome.tabs.get(tabId, (tab) => {
                    if (chrome.runtime.lastError) return;

                    if (tab.favIconUrl) {
                        updateTabMetadata(tabId, { favIconUrl: tab.favIconUrl });
                    } else {
                        // Use fallback favicon if needed
                        const fallbackFavicon = `chrome://favicon/size/16@1x/${encodeURIComponent(tabData.url)}`;
                        updateTabMetadata(tabId, { favIconUrl: fallbackFavicon });
                    }
                });
            }, 300); // Shorter delay since title already updated
        }
    }

    if (changes.favIconUrl && changes.favIconUrl !== tabData.favIconUrl) {
        tabData.favIconUrl = changes.favIconUrl;
        hasChanges = true;

        // Specifically notify about favicon changes
        sendMessageWithErrorHandling({
            action: "tabFaviconUpdated",
            tabId,
            favIconUrl: changes.favIconUrl
        });
    }

    if (changes.status === "complete" && tabData.status !== "complete") {
        tabData.status = "complete";
        tabData.loadCompleted = Date.now();
        hasChanges = true;
    }

    if (hasChanges) {
        tabData.lastUpdate = Date.now();
        browserState.tabs.set(tabId, tabData);

        // Only notify for significant changes to reduce message traffic
        sendMessageWithErrorHandling({
            action: "tabMetadataUpdated",
            tabId,
            changes
        });
    }
}

// New function to process link navigations
function processLinkNavigation(tabId, url, baseEdge) {
    // tabId/url come straight from the caller. The previous signature
    // (tabData, details, baseEdge) destructured tabId/url from `details`, but the
    // sole caller passes (tabId, url, baseData) — so `details` was the url STRING
    // and both destructured fields were undefined. Link-click edges never built.

    // Check for pending link data from content scripts
    const linkData = pendingLinkData[tabId];
    const recentClick = browserState.recentClicks?.[tabId];

    // If we have pending link data that matches this navigation
    if (linkData && (linkData.href === url || linkData.targetUrl === url)) {
        const edge = {
            ...baseEdge,
            type: "link-click",
            linkText: linkData.text,
            sourceElementType: linkData.elementType || "link",
            isFormSubmission: !!linkData.formData,
            formData: linkData.formData
        };

        // If we know the source tab, create an edge
        if (linkData.sourceTabId && linkData.sourceTabId !== tabId) {
            edge.source = linkData.sourceTabId;
            edge.sourceUrl = linkData.sourceUrl;

            tabEdges.set(`${linkData.sourceTabId}-${tabId}-${Date.now()}`, edge);
            updateGraphWithNewEdge(edge);
        }

        // Clear used data
        delete pendingLinkData[tabId];
    }
    // Use recentClicks as fallback
    else if (recentClick && (recentClick.targetUrl === url || url.includes(recentClick.targetUrl))) {
        const edge = {
            ...baseEdge,
            type: "link-click",
            linkText: recentClick.text,
            source: recentClick.sourceTabId,
            sourceUrl: recentClick.sourceUrl
        };

        tabEdges.set(`${recentClick.sourceTabId}-${tabId}-${Date.now()}`, edge);
        updateGraphWithNewEdge(edge);

        // Clear used data
        delete browserState.recentClicks[tabId];
    }

    // Update tab activity log with this navigation
    const activity = browserState.tabActivityLog.get(tabId) || { navigations: [] };
    if (!activity.navigations) activity.navigations = [];

    appendBounded(activity.navigations, {
        type: "link_navigation",
        url: url,
        timestamp: Date.now(),
        transitionType: baseEdge.transitionType,
        transitionQualifiers: baseEdge.transitionQualifiers || []
    }, MAX_ACTIVITY_NAVIGATIONS);

    browserState.tabActivityLog.set(tabId, activity);
}

// Clean up old entries from the processed navigations map
// eslint-disable-next-line no-unused-vars
function cleanProcessedNavigations() {
    const now = Date.now();
    for (const [id, data] of processedNavigations) {
        // Remove entries older than 5 seconds
        if (now - data.timestamp > 5000) {
            processedNavigations.delete(id);
        }
    }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (tab.active && (changeInfo.url || changeInfo.status === "complete")) refreshHomeRecommendationFocus();
    if (changeInfo.url || changeInfo.title || changeInfo.status === "complete") {
        markOmniboxSnapshotDirty();
    }
    if (changeInfo.url && tab.active) {
        const priorUrl = browserState.tabs.get(tabId)?.url || "";
        if (priorUrl && priorUrl !== tab.url) pendingRevisitOrigins.set(tabId, priorUrl);
    }
    if (tab.active && (changeInfo.url || changeInfo.status === "complete")) {
        scheduleQualifiedRevisitAccess(tab, pendingRevisitOrigins.get(tabId) || "");
    }
    // First check if webNavigation already handled this (for URL changes)
    if (changeInfo.url && processedNavigations.has(`${tabId}-${changeInfo.url}-${Date.now() - 1000}`)) {
        globalThis.TabtopiaLogger.debug("Skipping duplicate URL change already handled by webNavigation");
        // But still check for favicon even if URL was handled elsewhere
        if (!tab.favIconUrl) {
            faviconQueue.enqueue(tabId, tab.url);
        }
        return;
    }

    globalThis.TabtopiaLogger.debug(`Tab updated: ${tabId}`, changeInfo);

    // Track audio state changes
    if (changeInfo.audible !== undefined) {
        globalThis.TabtopiaLogger.debug(`🔊 [AudioTracking] Tab ${tabId} audible state changed to: ${changeInfo.audible}`);
        updateAudioTracking(tabId, changeInfo.audible);
    }

    // Initialize audio tracking for tabs that load already audible
    // (no prior changeInfo.audible event because the tab was created in an audible state)
    if (changeInfo.status === "complete" && tab.audible !== undefined) {
        const existingAudioData = browserState.tabAudioTracking.get(tabId);
        if (!existingAudioData && tab.audible) {
            globalThis.TabtopiaLogger.debug(`[AudioTracking] Initializing audio tracking for tab ${tabId} (already audible)`);
            updateAudioTracking(tabId, true);
        }
    }

    // Always check favicon for ANY tab update in an existing tab
    // This ensures we don't miss favicon updates for any navigation type
    if (browserState.tabs.has(tabId) && tab.url && !tab.favIconUrl) {
        // Schedule immediate check plus delayed check
        faviconQueue.enqueue(tabId, tab.url);
        faviconQueue.enqueue(tabId, tab.url);
    }

    // Handle different update types appropriately
    if (changeInfo.url) {
        // URL changes (that weren't caught by webNavigation)
        handleUrlChange(tabId, changeInfo, tab);
    }
    else if (changeInfo.title || changeInfo.favIconUrl) {
        // Metadata changes only
        updateTabMetadata(tabId, changeInfo);
    }
    else if (changeInfo.status === "complete") {
        // Load complete events
        handleLoadComplete(tabId, tab);
    }
});

// Add this debounce utility function
// eslint-disable-next-line no-unused-vars
function debounce(func, wait) {
    let timeout;
    return function (...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(this, args), wait);
    };
}

// Rate-limit message sending
let messageCounter = 0;
const MESSAGE_RATE_LIMIT = 20; // max messages per second
let lastMessageReset = Date.now();

function sendMessageWithRateLimit(message) {
    const now = Date.now();

    // Reset counter every second
    if (now - lastMessageReset > 1000) {
        messageCounter = 0;
        lastMessageReset = now;
    }

    // Check rate limit
    if (messageCounter >= MESSAGE_RATE_LIMIT) {
        globalThis.TabtopiaLogger.debug("Message rate limit exceeded, dropping:", message.action);
        return Promise.resolve();
    }

    messageCounter++;
    return sendMessageWithErrorHandling(message);
}

// Move complex navigation logic out of the direct handler
function handleUrlChange(tabId, changeInfo, tab) {
    // Queue this work to avoid blocking the main thread
    setTimeout(() => {
        try {
            const navigationType = detectNavigationType(tabId, changeInfo.url, changeInfo);
            recordNavigation({
                tabId,
                url: changeInfo.url,
                title: tab.title || "",
                transitionType: changeInfo.transitionType || "unknown",
                navigationType,
                timestamp: Date.now()
            });
        } catch (err) {
            globalThis.TabtopiaLogger.error("Error processing URL change:", err);
        }
    }, 0);
}

const webRequestData = new Map();

chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
        const { requestId, url, timeStamp, method, type, initiator, requestHeaders } = details;
        const referer = requestHeaders.find(h => h.name.toLowerCase() === "referer")?.value;
        webRequestData.set(requestId, {
            url,
            timeStamp,
            method,
            type,
            initiator,
            referer,
            redirects: [],
        });
    },
    { urls: ["<all_urls>"], types: ["main_frame"] },
    ["requestHeaders"]
);

chrome.webRequest.onBeforeRedirect.addListener(
    (details) => {
        const { requestId, redirectUrl, timeStamp } = details;
        const request = webRequestData.get(requestId);
        if (request) {
            request.redirects.push({ url: redirectUrl, timeStamp });
        }
    },
    { urls: ["<all_urls>"], types: ["main_frame"] }
);

// Clean, focused implementation for web navigation events
chrome.webNavigation.onCommitted.addListener((details) => {
    // Only process main frame navigations
    if (details.frameId !== 0) return;

    const { tabId, url, transitionType, transitionQualifiers } = details;
    const webRequestEntry = webRequestData.get(details.requestId);
    // Consumed here — release it so the Map doesn't grow unbounded over the
    // service worker's lifetime (one entry was set per main-frame request and
    // was never deleted).
    webRequestData.delete(details.requestId);

    // Skip chrome:// URLs and extension pages
    if (url.startsWith("chrome://") || url.startsWith(chrome.runtime.getURL(""))) return;

    // Create a unique ID for this navigation and mark as processed
    const navigationId = `${tabId}-${url}-${Date.now()}`;
    processedNavigations.set(navigationId, {
        timestamp: Date.now(),
        handled: true,
        type: transitionType,
        qualifiers: transitionQualifiers
    });

    // Get tab data then record the navigation
    chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError) {
            globalThis.TabtopiaLogger.error("Error getting tab:", chrome.runtime.lastError);
            return;
        }

        // Record the navigation - no edge creation here
        recordNavigation({
            tabId,
            url,
            title: tab.title || "",
            transitionType,
            transitionQualifiers,
            timestamp: Date.now(),
            navigationId,
            // Add dwell time if available from previous navigation
            dwellTimeMs: browserState.lastActive?.tabId === tabId ? Date.now() - browserState.lastActive.timestamp : null,
            webRequestData: webRequestEntry,
        });
    });
});

// Add this function if it doesn't exist already, or modify your existing one
function handleLoadComplete(tabId, tab) {
    // When a page load completes, check for favicon
    if (!tab.favIconUrl && tab.url) {
        // For typed navigation, favicon might not be available immediately
        // Set a delayed check to fetch it
        setTimeout(() => {
            chrome.tabs.get(tabId, (updatedTab) => {
                if (chrome.runtime.lastError) return;

                if (updatedTab.favIconUrl) {
                    // Now we have the favicon, update it
                    updateTabMetadata(tabId, { favIconUrl: updatedTab.favIconUrl });

                    // Also ensure the tab object in browserState has the favicon
                    const tabData = browserState.tabs.get(tabId);
                    if (tabData) {
                        tabData.favIconUrl = updatedTab.favIconUrl;
                        browserState.tabs.set(tabId, tabData);

                        // Explicit notification
                        sendMessageWithErrorHandling({
                            action: "tabFaviconUpdated",
                            tabId,
                            favIconUrl: updatedTab.favIconUrl
                        });
                    }
                } else if (tab.url) {
                    // If still no favicon, use a chrome://favicon URL as fallback
                    const fallbackFavicon = `chrome://favicon/size/16@1x/${encodeURIComponent(tab.url)}`;
                    updateTabMetadata(tabId, { favIconUrl: fallbackFavicon });

                    const tabData = browserState.tabs.get(tabId);
                    if (tabData) {
                        tabData.favIconUrl = fallbackFavicon;
                        browserState.tabs.set(tabId, tabData);

                        sendMessageWithErrorHandling({
                            action: "tabFaviconUpdated",
                            tabId,
                            favIconUrl: fallbackFavicon
                        });
                    }
                }
            });
        }, 500); // Delay to give the browser time to fetch the favicon
    }
}

// Add this after your chrome.tabs.onUpdated listener
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    globalThis.TabtopiaLogger.debug(`Tab ${removedTabId} was replaced by ${addedTabId}`);

    // Get the new tab data
    chrome.tabs.get(addedTabId, (tab) => {
        if (chrome.runtime.lastError) return;

        // Check if favicon was lost during replacement
        if (!tab.favIconUrl && tab.url) {
            // First try immediately with a fallback
            const fallbackFavicon = `chrome://favicon/size/16@1x/${encodeURIComponent(tab.url)}`;
            updateTabMetadata(addedTabId, { favIconUrl: fallbackFavicon });

            // Then try again after a delay to get the real favicon
            setTimeout(() => {
                chrome.tabs.get(addedTabId, (updatedTab) => {
                    if (chrome.runtime.lastError) return;

                    if (updatedTab.favIconUrl) {
                        updateTabMetadata(addedTabId, { favIconUrl: updatedTab.favIconUrl });
                    }
                });
            }, 500);
        } else if (tab.favIconUrl) {
            // Make sure we update the favicon if available
            updateTabMetadata(addedTabId, { favIconUrl: tab.favIconUrl });
        }

        // Update browserState to reflect the replaced tab
        const tabData = browserState.tabs.get(removedTabId);
        if (tabData) {
            // Transfer any relevant history/data from the removed tab to the added tab
            browserState.tabs.set(addedTabId, {
                ...tabData,
                id: addedTabId,
                url: tab.url,
                title: tab.title || tabData.title || "",
                favIconUrl: tab.favIconUrl || tabData.favIconUrl,
                windowId: tab.windowId,
                active: tab.active,
                lastUpdate: Date.now()
            });

            // Clean up the old tab
            browserState.tabs.delete(removedTabId);
        }

        // Notify that tab was replaced
        sendMessageWithErrorHandling({
            action: "tabReplaced",
            oldTabId: removedTabId,
            newTabId: addedTabId,
            tab: tab
        });
    });
});

// eslint-disable-next-line no-unused-vars
function checkAndUpdateFavicon(tabId, url) {
    // Just add to queue - the queue system handles the rest
    faviconQueue.enqueue(tabId, url);
}

// Set populated by opener-tracker.js content script via 'hasOpener' messages —
// kept as a secondary signal alongside chrome.tabs.onCreated's tab.openerTabId.
// Read/cleared by the merged chrome.tabs.onCreated listener above.
const tabsWithOpener = new Set();

function serializeHabitHistoryScore(score) {
    return {
        key: String(score?.key ?? ""),
        page: serializeHabitHistoryEvidence(score?.page),
        domain: serializeHabitHistoryEvidence(score?.domain)
    };
}

function serializeHabitHistoryEvidence(evidence) {
    return {
        // Extension messages serialize finite numbers reliably. `null` keeps
        // missing evidence distinguishable from a real low activation.
        activation: Number.isFinite(evidence?.activation) ? Number(evidence.activation) : null,
        accessCount: Number.isFinite(evidence?.accessCount) ? Number(evidence.accessCount) : 0,
        lastAccessAt: Number.isFinite(evidence?.lastAccessAt) ? Number(evidence.lastAccessAt) : 0
    };
}

// Message handler for various actions
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === "getBookmarkIntentEvidence") {
        const senderUrl = String(sender?.url || sender?.tab?.url || "");
        if (!senderUrl.startsWith(chrome.runtime.getURL("")) || sender?.tab?.incognito) {
            sendResponse({ success: false, error: "non-incognito extension pages only" });
            return true;
        }
        rankingDiagnosticsReady.then(async () => {
            await syncBookmarkIntentStudy();
            return { success: true, evidence: await bookmarkIntentStudy.evidence(message.pages) || {} };
        }).then(sendResponse).catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (message.type === "hasOpener") {
        if (sender.tab) {
            tabsWithOpener.add(sender.tab.id);
        }
        sendResponse({ received: true });
        return;
    }
    if (["recordHomeRecommendationImpression", "recordHomeRecommendationChoice", "cancelHomeRecommendationChoice", "snoozeHomeRecommendation", "getHomeRecommendationFeedback", "getHomeRecommendationDiagnostics"].includes(message.action)) {
        const senderUrl = String(sender?.url || sender?.tab?.url || "");
        if (!senderUrl.startsWith(chrome.runtime.getURL("")) || sender?.tab?.incognito) {
            sendResponse({ success: false, error: "non-incognito extension pages only" });
            return true;
        }
        rankingDiagnosticsReady.then(async () => {
            if (message.action === "getHomeRecommendationDiagnostics") return { success: true, summary: await homeRecommendationStore.summary() };
            if (message.action === "getHomeRecommendationFeedback") return { success: true, feedback: await homeRecommendationStore.getFeedback({ identities: Array.isArray(message.identities) ? message.identities : [] }) };
            const payload = { ...message, sourceTabId: sender?.tab?.id };
            const method = { recordHomeRecommendationImpression: "recordImpression", recordHomeRecommendationChoice: "recordChoice", cancelHomeRecommendationChoice: "cancelChoice", snoozeHomeRecommendation: "snooze" }[message.action];
            const recorded = await homeRecommendationStore[method](payload);
            if (recorded && message.action === "recordHomeRecommendationChoice") refreshHomeRecommendationFocus();
            if (recorded && message.action === "cancelHomeRecommendationChoice") refreshHomeRecommendationFocus();
            return { success: true, recorded };
        }).then(sendResponse).catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (["recordHomeContextImpression", "recordHomeContextChoice", "recordHomeContextDismissal", "getHomeContextDiagnostics"].includes(message.action)) {
        const senderUrl = String(sender?.url || sender?.tab?.url || "");
        if (!senderUrl.startsWith(chrome.runtime.getURL("")) || sender?.tab?.incognito) {
            sendResponse({ success: false, error: "non-incognito extension pages only" });
            return true;
        }
        rankingDiagnosticsReady.then(async () => {
            if (message.action === "getHomeContextDiagnostics") {
                return { success: true, summary: await homeContextDiagnostics.getSummary() };
            }
            const sourceTabId = sender?.tab?.id;
            const method = {
                recordHomeContextImpression: "recordImpression",
                recordHomeContextChoice: "recordChoice",
                recordHomeContextDismissal: "recordDismissal"
            }[message.action];
            return { success: true, recorded: await homeContextDiagnostics[method](message, sourceTabId) };
        }).then(sendResponse)
            .catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (message.action === "getRankingDiagnostics") {
        rankingDiagnosticsReady
            .then(async () => {
                await syncBookmarkIntentStudy();
                const exposure = await predictionExposureReady;
                return Promise.all([
                    rankingDiagnostics.getSummary(), revisitStudy.getSummary(), bookmarkIntentStudy.summary(),
                    exposure?.getSummary() || null
                ]);
            })
            .then(([summary, revisit, bookmarks, exposure]) => sendResponse({
                success: true,
                enabled: rankingDiagnostics.isEnabled(),
                installType: rankingDiagnosticsInstallType,
                summary,
                revisitStudy: revisit || null,
                bookmarkIntentStudy: bookmarks || null,
                predictionExposure: exposure || null
            }))
            .catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (message.action === "getLikelyTab" || message.action === "recordPredictionExposure") {
        // Home only: an extension page in a normal window. The prediction uses
        // the Home tab as the current tab, exactly as the shadow study does
        // when a qualified access lands on Home.
        const senderUrl = String(sender?.url || sender?.tab?.url || "");
        const homeTabId = sender?.tab?.id;
        if (!senderUrl.startsWith(chrome.runtime.getURL("")) || sender?.tab?.incognito || !Number.isInteger(homeTabId)) {
            sendResponse({ success: false, error: "non-incognito extension pages only" });
            return true;
        }
        const work = message.action === "getLikelyTab"
            ? likelyTabForHome(homeTabId)
            : recordHomePredictionExposure(message);
        work.then(result => sendResponse({ success: true, ...result }))
            .catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (message.action === "setPredictionExposure") {
        predictionExposureReady
            .then(exposure => {
                if (!exposure) throw new Error("prediction exposure unavailable");
                return exposure.setExposureEnabled(Boolean(message.enabled));
            })
            .then(enabled => {
                if (!enabled) {
                    omniboxArm = null;
                    resetOmniboxPrediction();
                }
                sendResponse({ success: true, enabled });
            })
            .catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (message.action === "setRankingDiagnostics") {
        rankingDiagnosticsReady
            .then(() => rankingDiagnostics.setEnabled(Boolean(message.enabled)))
            .then(async enabled => {
                if (!enabled) {
                    bookmarkIntentRevision += 1;
                    cancelHomeRecommendationTimer();
                    await Promise.all([homeContextDiagnostics.clear(), homeRecommendationStore.clear(), revisitStudy.clear(), bookmarkIntentStudy.clear(), predictionExposure.clear()]);
                    bookmarkIntentDirty = true;
                }
                sendResponse({ success: true, enabled });
            })
            .catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (message.action === "clearRankingDiagnostics") {
        rankingDiagnosticsReady
            .then(() => {
                cancelHomeRecommendationTimer();
                bookmarkIntentRevision += 1;
                bookmarkIntentDirty = true;
                return Promise.all([rankingDiagnostics.clear(), homeContextDiagnostics.clear(), homeRecommendationStore.clear(), revisitStudy.clear(), bookmarkIntentStudy.clear(), predictionExposure.clear()]);
            })
            .then(() => sendResponse({ success: true }))
            .catch(error => sendResponse({ success: false, error: String(error?.message || error) }));
        return true;
    }
    if (message.action === "scoreHabitHistory") {
        const senderUrl = String(sender?.url || sender?.tab?.url || "");
        if (!senderUrl.startsWith(chrome.runtime.getURL(""))) {
            sendResponse({ success: false, scores: [], error: "extension pages only" });
            return true;
        }
        const candidates = (Array.isArray(message.candidates) ? message.candidates : [])
            .slice(0, HABIT_HISTORY_CANDIDATE_LIMIT)
            .flatMap(candidate => {
                const url = typeof candidate?.url === "string" ? candidate.url : "";
                const key = candidate?.key;
                if (!url || url.length > 8192 || !["string", "number"].includes(typeof key)) return [];
                return [{ key: String(key), url }];
            });

        Promise.all([rankingDiagnosticsReady, revisitReady])
            .then(([, store]) => {
                if (rankingDiagnosticsInstallType !== "development" || !store) {
                    return { success: false, scores: [], error: "development-only" };
                }
                return store.scoreHistoryCandidates(candidates)
                    .then(scores => ({
                        success: true,
                        scores: scores.map(serializeHabitHistoryScore)
                    }));
            })
            .then(sendResponse)
            .catch(error => sendResponse({
                success: false,
                scores: [],
                error: String(error?.message || error)
            }));
        return true;
    }
    globalThis.TabtopiaLogger.debug("🔍 Background script received message:", message);
    globalThis.TabtopiaLogger.debug("🔍 Message action:", message.action);
    globalThis.TabtopiaLogger.debug("🔍 Message type:", message.type);
    globalThis.TabtopiaLogger.debug("🔍 Sender tab ID:", sender.tab?.id);

    // Handle ping requests for testing
    if (message.action === "ping") {
        globalThis.TabtopiaLogger.debug("Ping received from debug tools");
        sendResponse({ success: true, message: "pong", timestamp: Date.now() });
        return true;
    }

    // Handle debug state requests
    if (message.action === "getDebugState") {
        globalThis.TabtopiaLogger.debug("✅ getDebugState action detected!");
        globalThis.TabtopiaLogger.debug("Message received (getDebugState) from tab", sender.tab.id);
        globalThis.TabtopiaLogger.debug("browserState available:", !!browserState);
        globalThis.TabtopiaLogger.debug("browserState properties:", browserState ? Object.keys(browserState) : "null");

        // Prepare the response with detailed logging
        const stateToSend = {
            tabs: browserState.tabs ? [...browserState.tabs.values()] : [],
            windows: browserState.windows ? [...browserState.windows.values()] : [],
            tabHistory: browserState.tabHistory ? [...browserState.tabHistory.entries()] : [],
            tabRelationships: browserState.tabRelationships ? [...browserState.tabRelationships.entries()] : [],
            tabActivityLog: browserState.tabActivityLog ? [...browserState.tabActivityLog.entries()] : [],
            tabAudioTracking: browserState.tabAudioTracking ? [...browserState.tabAudioTracking.entries()] : [],
            graphData: browserState.graphData || { summaries: {}, customEdges: [], nodePositions: {} }
        };

        // Log what we're sending
        globalThis.TabtopiaLogger.debug("Sending debug state response with:", {
            "tabHistory": stateToSend.tabHistory ? `present (${Array.isArray(stateToSend.tabHistory) ? "array" : typeof stateToSend.tabHistory})` : "missing",
            "tabRelationships": stateToSend.tabRelationships ? `present (${Array.isArray(stateToSend.tabRelationships) ? "array" : typeof stateToSend.tabRelationships})` : "missing",
            "tabActivityLog": stateToSend.tabActivityLog ? `present (${Array.isArray(stateToSend.tabActivityLog) ? "array" : typeof stateToSend.tabActivityLog})` : "missing",
            "graphData": stateToSend.graphData ? "present" : "missing",
            "tabs count": stateToSend.tabs ? (Array.isArray(stateToSend.tabs) ? stateToSend.tabs.length : "not array") : "missing",
            "windows count": stateToSend.windows ? (Array.isArray(stateToSend.windows) ? stateToSend.windows.length : "not array") : "missing"
        });

        // Convert Maps to Arrays for serialization if needed
        if (browserState.tabHistory instanceof Map) {
            globalThis.TabtopiaLogger.debug("Converting tabHistory Map to Array for serialization");
            const historyArray = [];
            browserState.tabHistory.forEach((entries, tabId) => {
                entries.forEach(entry => {
                    historyArray.push({
                        tabId: tabId,
                        ...entry
                    });
                });
            });
            stateToSend.tabHistory = historyArray;
        }

        if (browserState.tabRelationships instanceof Map) {
            globalThis.TabtopiaLogger.debug("Converting tabRelationships Map to Array for serialization");
            const relationshipsArray = [];
            browserState.tabRelationships.forEach((relationship, tabId) => {
                relationshipsArray.push({
                    tabId: tabId,
                    ...relationship
                });
            });
            stateToSend.tabRelationships = relationshipsArray;
        }

        if (browserState.tabActivityLog instanceof Map) {
            globalThis.TabtopiaLogger.debug("Converting tabActivityLog Map to Array for serialization");
            const activityArray = [];
            browserState.tabActivityLog.forEach((activities, tabId) => {
                if (Array.isArray(activities)) {
                    activities.forEach(activity => {
                        activityArray.push({
                            tabId: tabId,
                            ...activity
                        });
                    });
                } else if (activities && typeof activities === "object") {
                    activityArray.push({
                        tabId: tabId,
                        ...activities
                    });
                }
            });
            stateToSend.tabActivityLog = activityArray;
        }

        const response = {
            success: true,
            state: stateToSend
        };

        globalThis.TabtopiaLogger.debug("Sending response to debug tools:", response);
        globalThis.TabtopiaLogger.debug("Response keys:", Object.keys(response));
        globalThis.TabtopiaLogger.debug("State keys:", Object.keys(stateToSend));

        sendResponse(response);
        return true; // Keep the message channel open for async response
    }

    // Handle clearing graph data
    if (message.action === "clearGraphData") {
        browserState.graphData = { nodePositions: {}, customEdges: [], summaries: {} };
        saveStateToStorage();
        sendResponse({ success: true });
        return true;
    }

    // Handle clearing history data
    if (message.action === "clearHistoryData") {
        // tabHistory is a Map — clear in place rather than reassigning to []
        if (browserState.tabHistory instanceof Map) {
            browserState.tabHistory.clear();
        } else {
            browserState.tabHistory = new Map();
        }
        saveStateToStorage();
        sendResponse({ success: true });
        return true;
    }

    // Handle clearing activity log
    if (message.action === "clearActivityLog") {
        // tabActivityLog is a Map — clear in place rather than reassigning to []
        if (browserState.tabActivityLog instanceof Map) {
            browserState.tabActivityLog.clear();
        } else {
            browserState.tabActivityLog = new Map();
        }
        saveStateToStorage();
        sendResponse({ success: true });
        return true;
    }

    // Ensure we have a valid message (check both action and type fields)
    if (!message || (!message.action && !message.type)) {
        globalThis.TabtopiaLogger.warn("Invalid message received:", message);
        return false;
    }

    // Handle tab activity events from newtab pages
    if (message.action === "updateTabActivity" && message.tabId && message.event) {
        const activityLog = browserState.tabActivityLog.get(message.tabId) || {
            totalTimeSpent: 0,
            firstSeen: Date.now(),
            lastTouch: null,
            events: []
        };

        // Ensure events array exists
        if (!activityLog.events) {
            activityLog.events = [];
        }

        // Add the event to the events array
        appendBounded(activityLog.events, message.event, MAX_ACTIVITY_EVENTS);
        browserState.tabActivityLog.set(message.tabId, activityLog);
        globalThis.TabtopiaLogger.debug(`Tab ${message.tabId} activity updated from message:`, message.event);
        sendResponse({ success: true });
        return true;
    }

    try {
        const messageType = message.type || message.action;
        globalThis.TabtopiaLogger.debug(`Message received (${messageType}) from ${sender.tab ? "tab " + sender.tab.id : "extension"}`);

        switch (messageType) {
            case "contentUpdate":
                handleContentUpdate(message.data, sender);
                sendResponse({ success: true });
                return true;
            case "getTabId":
                if (sender.tab && sender.tab.id) {
                    sendResponse({ tabId: sender.tab.id });
                } else {
                    sendResponse({ tabId: null });
                }
                return true;
            case "getTabHistory":
                if (!message.tabId) {
                    globalThis.TabtopiaLogger.warn("getTabHistory called without tabId", message);
                    sendResponse({ error: "No tabId provided" });
                    return true;
                }
                const history = browserState.tabHistory.get(message.tabId) || [];
                const relationship = browserState.tabRelationships.get(message.tabId);
                sendResponse({ history, relationship });
                return true;
            case "getState":
                revisitReady
                    .then(store => sendResponse({
                        tabs: browserState.tabs ? [...browserState.tabs.entries()] : [],
                        windows: browserState.windows ? [...browserState.windows.entries()] : [],
                        tabHistory: browserState.tabHistory ? [...browserState.tabHistory.entries()] : [],
                        tabRelationships: browserState.tabRelationships ? [...browserState.tabRelationships.entries()] : [],
                        tabActivityLog: browserState.tabActivityLog ? [...browserState.tabActivityLog.entries()] : [],
                        nonReturnWindow: store?.estimateNonReturnWindow() || null
                    }))
                    .catch(() => sendResponse({
                        tabs: browserState.tabs ? [...browserState.tabs.entries()] : [],
                        windows: browserState.windows ? [...browserState.windows.entries()] : [],
                        tabHistory: browserState.tabHistory ? [...browserState.tabHistory.entries()] : [],
                        tabRelationships: browserState.tabRelationships ? [...browserState.tabRelationships.entries()] : [],
                        tabActivityLog: browserState.tabActivityLog ? [...browserState.tabActivityLog.entries()] : [],
                        nonReturnWindow: null
                    }));
                return true; // Prevent fallback handler
            case "getInitialState":
                globalThis.TabtopiaLogger.debug("🔍 🔍 🔍 getInitialState request received - AUDIO DEBUG MODE 🔍 🔍 🔍");

                // Handle getInitialState request with current tabs and bookmark fallback
                (async () => {
                    try {
                        // Get current tabs from Chrome API
                        const currentTabs = await chrome.tabs.query({});
                        globalThis.TabtopiaLogger.debug(`📋 Found ${currentTabs.length} current tabs`);

                        // Debug: Show current audio tracking state
                        globalThis.TabtopiaLogger.debug(`🔊 [getInitialState] Audio tracking map has ${browserState.tabAudioTracking.size} entries:`,
                            Array.from(browserState.tabAudioTracking.entries()));

                        // Transform tabs to the expected format
                        const formattedTabs = currentTabs.map(tab => {
                            // Get audio tracking data - try both numeric and string tab IDs
                            let audioData = browserState.tabAudioTracking.get(tab.id);
                            if (!audioData) {
                                // Try string version if numeric doesn't work
                                audioData = browserState.tabAudioTracking.get(String(tab.id));
                            }
                            if (!audioData) {
                                // Try "tab" prefixed version
                                audioData = browserState.tabAudioTracking.get(`tab${tab.id}`);
                            }

                            // Fallback to empty data
                            audioData = audioData || {
                                totalAudioDuration: 0,
                                isCurrentlyAudible: false,
                                audioStartTime: null
                            };

                            // Debug logging for audio data
                            if (tab.audible || audioData.totalAudioDuration > 0 || audioData.isCurrentlyAudible) {
                                globalThis.TabtopiaLogger.debug(`🔊 [getInitialState] Tab ${tab.id} audio data:`, {
                                    title: tab.title,
                                    chromeAudible: tab.audible,
                                    trackedAudible: audioData.isCurrentlyAudible,
                                    totalDuration: audioData.totalAudioDuration,
                                    audioStartTime: audioData.audioStartTime
                                });
                            }

                            return {
                                id: tab.id,
                                windowId: tab.windowId,
                                title: tab.title || "Untitled",
                                url: tab.url || "",
                                favIconUrl: tab.favIconUrl,
                                active: tab.active,
                                audible: tab.audible || false,
                                mutedInfo: tab.mutedInfo,
                                lastAccessed: Date.now(),
                                timeSpent: 0, // Fresh session - start with 0
                                sessionStartTime: Date.now(), // Track session boundary
                                totalAudioDuration: audioData.totalAudioDuration,
                                isCurrentlyAudible: audioData.isCurrentlyAudible,
                                index: tab.index
                            };
                        });

                        // Add bookmark fallback data if needed
                        const bookmarkFallback = {
                            id: "bookmark-fallback",
                            windowId: "bookmark",
                            title: "Bookmarks",
                            url: "chrome://bookmarks/",
                            favIconUrl: "chrome://favicon/chrome://bookmarks/",
                            active: false,
                            lastAccessed: Date.now(),
                            timeSpent: 0,
                            isBookmark: true
                        };

                        const response = {
                            success: true,
                            tabs: formattedTabs,
                            bookmarkFallback: bookmarkFallback,
                            browserState: {
                                tabs: browserState.tabs ? [...browserState.tabs.entries()] : [],
                                windows: browserState.windows ? [...browserState.windows.entries()] : [],
                                tabHistory: browserState.tabHistory ? [...browserState.tabHistory.entries()] : [],
                                tabRelationships: browserState.tabRelationships ? [...browserState.tabRelationships.entries()] : [],
                                tabActivityLog: browserState.tabActivityLog ? [...browserState.tabActivityLog.entries()] : []
                            },
                            timestamp: Date.now()
                        };

                        globalThis.TabtopiaLogger.debug("✅ Sending getInitialState response with", formattedTabs.length, "tabs");
                        sendResponse(response);

                    } catch (error) {
                        globalThis.TabtopiaLogger.error("❌ Error in getInitialState handler:", error);
                        sendResponse({
                            success: false,
                            error: error.message,
                            tabs: [],
                            browserState: {
                                tabs: [],
                                windows: [],
                                tabHistory: [],
                                tabRelationships: [],
                                tabActivityLog: []
                            }
                        });
                    }
                })();

                return true; // Keep message channel open for async response
            case "getDebugState":
                globalThis.TabtopiaLogger.debug("✅ getDebugState case in switch statement triggered!");
                // Prepare the response with detailed logging
                const stateToSend = {
                    tabs: browserState.tabs ? [...browserState.tabs.values()] : [],
                    windows: browserState.windows ? [...browserState.windows.values()] : [],
                    tabHistory: browserState.tabHistory ? [...browserState.tabHistory.entries()] : [],
                    tabRelationships: browserState.tabRelationships ? [...browserState.tabRelationships.entries()] : [],
                    tabActivityLog: browserState.tabActivityLog ? [...browserState.tabActivityLog.entries()] : [],
                    graphData: browserState.graphData || { summaries: {}, customEdges: [], nodePositions: {} }
                };

                // Convert Maps to Arrays for serialization if needed
                if (browserState.tabHistory instanceof Map) {
                    globalThis.TabtopiaLogger.debug("Converting tabHistory Map to Array for serialization");
                    const historyArray = [];
                    browserState.tabHistory.forEach((entries, tabId) => {
                        entries.forEach(entry => {
                            historyArray.push({
                                tabId: tabId,
                                ...entry
                            });
                        });
                    });
                    stateToSend.tabHistory = historyArray;
                }

                if (browserState.tabRelationships instanceof Map) {
                    globalThis.TabtopiaLogger.debug("Converting tabRelationships Map to Array for serialization");
                    const relationshipsArray = [];
                    browserState.tabRelationships.forEach((relationship, tabId) => {
                        relationshipsArray.push({
                            tabId: tabId,
                            ...relationship
                        });
                    });
                    stateToSend.tabRelationships = relationshipsArray;
                }

                if (browserState.tabActivityLog instanceof Map) {
                    globalThis.TabtopiaLogger.debug("Converting tabActivityLog Map to Array for serialization");
                    const activityArray = [];
                    browserState.tabActivityLog.forEach((activities, tabId) => {
                        if (Array.isArray(activities)) {
                            activities.forEach(activity => {
                                activityArray.push({
                                    tabId: tabId,
                                    ...activity
                                });
                            });
                        } else if (activities && typeof activities === "object") {
                            activityArray.push({
                                tabId: tabId,
                                ...activities
                            });
                        }
                    });
                    stateToSend.tabActivityLog = activityArray;
                }

                const response = {
                    success: true,
                    state: stateToSend
                };

                globalThis.TabtopiaLogger.debug("Sending response to debug tools:", response);
                globalThis.TabtopiaLogger.debug("Response keys:", Object.keys(response));
                globalThis.TabtopiaLogger.debug("State keys:", Object.keys(stateToSend));

                sendResponse(response);
                return true;
            case "LINK_TEXT_CAPTURED":
                if (sender.tab) {
                    const tabId = sender.tab.id;
                    globalThis.TabtopiaLogger.debug(`Link text captured in tab ${tabId}:`, message.data);

                    // Store for correlation with navigation events
                    pendingLinkData[tabId] = message.data;

                    // Clean up after timeout to prevent memory leaks
                    setTimeout(() => {
                        if (pendingLinkData[tabId]) {
                            delete pendingLinkData[tabId];
                        }
                    }, 5000);
                }
                sendResponse({ success: true });
                return true;
            case "store_link_context":
                handleLinkContext(message, sender);
                sendResponse({ success: true });
                return true;
            case "linkClicked":
                globalThis.TabtopiaLogger.debug("Link click detected:", {
                    fromUrl: sender.tab.url,
                    toUrl: message.url,
                    tabId: sender.tab.id
                });

                // Store the click so we can connect it to the subsequent navigation
                browserState.recentClicks = browserState.recentClicks || {};
                browserState.recentClicks[sender.tab.id] = {
                    timestamp: Date.now(),
                    sourceUrl: sender.tab.url,
                    targetUrl: message.url
                };
                sendResponse({ success: true });
                return true;
            case "navigation_event":
                // Extract tab information, ensuring we capture the proper tabId
                const tabId = sender.tab?.id;
                const windowId = sender.tab?.windowId;

                globalThis.TabtopiaLogger.debug("Navigation event:", {
                    tabId,
                    windowId,
                    url: message.data.targetUrl
                });

                // Only proceed if we have a valid tabId
                if (!tabId) {
                    globalThis.TabtopiaLogger.error("Navigation event missing tabId, cannot process:", message);
                    sendResponse({ success: false, error: "Missing tabId" });
                    return true;
                }

                // Force treemap update
                sendMessageWithErrorHandling({
                    action: "tabUpdated",
                    tabId,
                    changeInfo: {
                        url: message.data.targetUrl,
                        title: message.data.text
                    },
                    tab: {
                        id: tabId,
                        windowId,
                        url: message.data.targetUrl,
                        title: message.data.text
                    }
                });
                sendResponse({ success: true });
                return true;
            // Add other message types as needed
            // Add this case for getFavicon
            case "getFavicon":
                const proxyUrl = chrome.runtime.getURL(`_favicon/?pageUrl=${encodeURIComponent(message.url)}`);
                sendResponse({ faviconUrl: proxyUrl });
                return true;

            case "getHeroImagesForUrl":
                // First check browserState for cached hero images
                if (browserState.heroImages && browserState.heroImages.get && message.url) {
                    const heroImageData = browserState.heroImages.get(message.url);
                    if (heroImageData && heroImageData.images && heroImageData.images.length > 0) {
                        globalThis.TabtopiaLogger.debug("🔍 Found hero images in browserState for URL:", message.url, {
                            count: heroImageData.images.length,
                            title: heroImageData.title
                        });
                        sendResponse(heroImageData);
                        return;
                    }
                }

                // If not in browserState, check storage
                chrome.storage.local.get(["heroImages"], (result) => {
                    const heroImagesStore = result.heroImages || {};
                    if (heroImagesStore[message.url] &&
                        heroImagesStore[message.url].images &&
                        heroImagesStore[message.url].images.length > 0) {

                        globalThis.TabtopiaLogger.debug("📦 Found hero images in storage for URL:", message.url, {
                            count: heroImagesStore[message.url].images.length,
                            title: heroImagesStore[message.url].title
                        });

                        // Update browserState for next time (cache warming)
                        if (browserState.heroImages && browserState.heroImages.set) {
                            browserState.heroImages.set(message.url, heroImagesStore[message.url]);
                        }

                        sendResponse(heroImagesStore[message.url]);
                    } else {
                        // No need to log a warning for every URL without hero images
                        // Silently return empty result
                        sendResponse({ images: null });
                    }
                });
                return true;
            case "extractContent":
                // Handle content extraction requests from newtab page
                globalThis.TabtopiaLogger.debug("🔍 Content extraction request:", message.url);

                (async () => {
                    try {
                        const content = await extractTabContentInWorker(message.url);
                        sendResponse({
                            success: true,
                            content: content,
                            source: "background-worker",
                            timestamp: Date.now()
                        });
                    } catch (error) {
                        globalThis.TabtopiaLogger.error("Error extracting content in worker:", error);
                        sendResponse({
                            success: false,
                            error: error.message,
                            content: null
                        });
                    }
                })();

                return true; // Keep channel open for async response
            case "storeHeroImages":
                // Only log hero image extraction if we actually found some images
                if (message.data.heroImages && message.data.heroImages.length > 0) {
                    globalThis.TabtopiaLogger.debug("📸 HERO IMAGE EXTRACTION:", {
                        url: message.data.url,
                        title: message.data.title,
                        imageCount: message.data.heroImages.length,
                        dwellTime: Math.round(message.data.dwellTime / 1000) + "s",
                        scrollDepth: message.data.scrollDepth + "px"
                    });

                    // Log the actual images being extracted
                    globalThis.TabtopiaLogger.debug("📸 Hero images found:", message.data.heroImages.map(img => ({
                        src: img.src.substring(0, 100) + (img.src.length > 100 ? "..." : ""),
                        score: img.score,
                        dimensions: `${img.width}x${img.height}`,
                        isMetaImage: !!img.isMetaImage
                    })));

                    // Log the tab history for this URL to provide context
                    const tabId = sender.tab?.id;
                    if (tabId) {
                        const history = browserState.tabHistory.get(tabId) || [];
                        if (history.length > 0) {
                            const recentNav = history[0];
                            globalThis.TabtopiaLogger.debug("📸 Tab history for hero image URL:", {
                                tabId,
                                dwellTimeMs: recentNav.dwellTimeMs,
                                dwellTimeFormatted: recentNav.dwellTimeMs ? Math.round(recentNav.dwellTimeMs / 1000) + "s" : "N/A",
                                url: recentNav.url,
                                title: recentNav.title,
                                totalNavigations: history.length
                            });
                        }
                    }
                }

                // Add to browserState (core shared data structure)
                const heroImageData = compactHeroImageRecord({
                    images: message.data.heroImages,
                    title: message.data.title,
                    timestamp: message.data.timestamp,
                    dwellTime: message.data.dwellTime,
                    scrollDepth: message.data.scrollDepth
                });

                if (!message.data.url || heroImageData.images.length === 0) {
                    sendResponse({ success: false, error: "No persistable hero images" });
                    return true;
                }

                // Update browserState with hero image data
                browserState.heroImages.set(message.data.url, heroImageData);

                // Notify all listeners about new hero image data
                browserState.notifyChange("heroImage", {
                    type: "added",
                    url: message.data.url,
                    data: heroImageData
                });

                persistHeroImageRecord(message.data.url, heroImageData)
                    .then(() => {
                        globalThis.TabtopiaLogger.debug("✅ Successfully stored hero images for", message.data.url);
                        sendResponse({ success: true });
                    })
                    .catch(error => {
                        globalThis.TabtopiaLogger.error("❌ Error storing hero images:", error);
                        sendResponse({ success: false, error: error.message });
                    });
                return true; // Prevent fallback handler

            case "getAudioTrackingStats":
                globalThis.TabtopiaLogger.debug("🔍 getAudioTrackingStats request received");
                globalThis.TabtopiaLogger.debug("🔊 [DEBUG] Current tabAudioTracking map:", Array.from(browserState.tabAudioTracking.entries()));

                const audioStats = {
                    totalTrackedTabs: browserState.tabAudioTracking.size,
                    currentlyAudibleTabs: 0,
                    totalAudioDuration: 0,
                    trackedTabs: []
                };

                browserState.tabAudioTracking.forEach((audioData, tabId) => {
                    if (audioData.isCurrentlyAudible) {
                        audioStats.currentlyAudibleTabs++;
                    }
                    audioStats.totalAudioDuration += getCurrentAudioDuration(tabId);
                    audioStats.trackedTabs.push({
                        tabId,
                        totalAudioDuration: audioData.totalAudioDuration,
                        isCurrentlyAudible: audioData.isCurrentlyAudible,
                        currentDuration: getCurrentAudioDuration(tabId)
                    });
                });

                sendResponse({ success: true, data: audioStats });
                return true;

            case "getCurrentAudioDuration":
                globalThis.TabtopiaLogger.debug("🔍 getCurrentAudioDuration request received for tab:", message.tabId);

                if (!message.tabId) {
                    sendResponse({ success: false, error: "Tab ID required" });
                    return true;
                }

                const duration = getCurrentAudioDuration(message.tabId);
                sendResponse({ success: true, duration });
                return true;

            case "resetAudioTracking":
                globalThis.TabtopiaLogger.debug("🔍 resetAudioTracking request received");

                if (message.tabId) {
                    // Reset specific tab
                    const audioData = browserState.tabAudioTracking.get(message.tabId);
                    if (audioData) {
                        browserState.tabAudioTracking.set(message.tabId, {
                            totalAudioDuration: 0,
                            isCurrentlyAudible: false,
                            audioStartTime: null
                        });
                        globalThis.TabtopiaLogger.debug(`[AudioTracking] Reset audio tracking for tab ${message.tabId}`);
                        sendResponse({ success: true, message: `Audio tracking reset for tab ${message.tabId}` });
                    } else {
                        sendResponse({ success: false, error: `No audio tracking data found for tab ${message.tabId}` });
                    }
                } else {
                    // Reset all audio tracking
                    browserState.tabAudioTracking.clear();
                    globalThis.TabtopiaLogger.debug("[AudioTracking] Reset all audio tracking data");
                    sendResponse({ success: true, message: "All audio tracking data reset" });
                }

                saveStateToStorage();
                return true;

            default:
                globalThis.TabtopiaLogger.warn("Unknown message type:", messageType);
                sendResponse({ received: true, error: "Unknown message type" });
                return true; // Prevent fallback handler
        }
    } catch (error) {
        globalThis.TabtopiaLogger.error("Error handling message:", error);
        // Always send a response to close the message channel properly
        sendResponse({ success: false, error: error.toString() });
        return true;
    }

    // Should not reach here due to return statements in switch cases
    return false;
});

/**
 * Send messages with enhanced error handling
 * Gracefully handles "Could not establish connection" errors
 * which happen when there's no receiver for the message
 * @param {Object} message - Message to send
 * @returns {Promise} - Promise that resolves to response or null
 */
function sendMessageWithErrorHandling(message) {
    try {
        // Don't log common expected errors
        const isSilent = message.silent === true;

        // Implement timeout to prevent hanging message channels
        const timeoutPromise = new Promise((resolve) => {
            setTimeout(() => resolve(null), 1000); // 1 second timeout
        });

        const messagePromise = chrome.runtime.sendMessage(message).catch(error => {
            // Check for the specific connection error that happens when no receivers exist
            if (error && error.message && error.message.includes("Receiving end does not exist")) {
                if (!isSilent) {
                    // Debug level only - this is an expected condition when no receivers
                    globalThis.TabtopiaLogger.debug("Message sent but no receivers available:", message.action || message.type);
                }
            } else {
                // Log other errors as actual problems
                globalThis.TabtopiaLogger.error("Error sending message:", error);
            }
            return null;
        });

        // Race between the message and the timeout
        return Promise.race([messagePromise, timeoutPromise]);
    } catch (error) {
        globalThis.TabtopiaLogger.debug("Error in sendMessageWithErrorHandling:", error);
        return Promise.resolve(null);
    }
}

// 3. Add a periodic cleanup function to prevent memory leaks
function cleanupDataStructures() {
    try {
        const now = Date.now();
        const OLD_TAB_THRESHOLD = 24 * 60 * 60 * 1000; // 24 hours

        // Clean up browserState.tabs for tabs that no longer exist
        chrome.tabs.query({}, (tabs) => {
            const activeTabs = new Set(tabs.map(tab => tab.id));

            // Clean up tabs that no longer exist
            for (const [tabId] of browserState.tabs) {
                if (!activeTabs.has(tabId)) {
                    browserState.tabs.delete(tabId);
                    browserState.tabHistory.delete(tabId);
                    browserState.tabRelationships.delete(tabId);
                    browserState.tabActivityLog.delete(tabId);
                }
            }

            // Clean up stale edges
            for (const [key, edge] of tabEdges) {
                const sourceExists = activeTabs.has(edge.source);
                const targetExists = activeTabs.has(edge.target);

                if (!sourceExists || !targetExists || (now - edge.timestamp > OLD_TAB_THRESHOLD)) {
                    tabEdges.delete(key);
                }
            }
        });

        // Clean processedNavigations
        for (const [id, data] of processedNavigations) {
            // Remove entries older than 5 seconds
            if (now - data.timestamp > 5000) {
                processedNavigations.delete(id);
            }
        }

        // Evict orphaned webRequest entries — requests that set an entry but
        // never committed (aborted loads, closed tabs). Committed navigations
        // delete their own entry in onCommitted; this is the backstop that keeps
        // the Map from growing for the service worker's whole lifetime.
        const WEBREQUEST_TTL = 2 * 60 * 1000; // 2 minutes
        for (const [requestId, data] of webRequestData) {
            if (now - data.timeStamp > WEBREQUEST_TTL) {
                webRequestData.delete(requestId);
            }
        }

        globalThis.TabtopiaLogger.debug("Data structures cleaned up:", {
            tabs: browserState.tabs.size,
            edges: tabEdges.size,
            processedNavigations: processedNavigations.size,
            webRequestData: webRequestData.size
        });
    } catch (error) {
        globalThis.TabtopiaLogger.error("Error in cleanup:", error);
    }
}

// Run cleanup every 5 minutes
setInterval(cleanupDataStructures, 5 * 60 * 1000);

// Fix for process navigation function - implement missing methods
// eslint-disable-next-line no-unused-vars
function processDirectNavigation(tabData, details) {
    // Implementation for direct navigation
    const activity = browserState.tabActivityLog.get(details.tabId) || { navigations: [] };
    if (!activity.navigations) activity.navigations = [];

    appendBounded(activity.navigations, {
        type: "direct_navigation",
        url: details.url,
        timestamp: Date.now(),
        transitionType: details.transitionType || "unknown",
        transitionQualifiers: details.transitionQualifiers || []
    }, MAX_ACTIVITY_NAVIGATIONS);

    browserState.tabActivityLog.set(details.tabId, activity);
}

// Focused navigation recorder that only updates state - no edge creation
function recordNavigation(details) {
    const { tabId, url, title, transitionType, transitionQualifiers, timestamp, dwellTimeMs, webRequestData } = details;

    try {
        // Extract search query if this is a search engine URL
        const searchQuery = extractSearchQuery(url);

        // Update the tab history collection
        const history = browserState.tabHistory.get(tabId) || [];

        // Add this navigation to the start (most recent)
        history.unshift({
            url,
            title: title || "",
            timestamp,
            transitionType: transitionType || "unknown",
            transitionQualifiers: transitionQualifiers || [],
            dwellTimeMs: dwellTimeMs || 0, // Include dwell time if available
            searchQuery: searchQuery, // Add search query if present
            referer: webRequestData?.referer,
            redirects: webRequestData?.redirects,
        });

        // Limit history size
        if (history.length > 50) {
            history.splice(50); // Remove old entries
        }

        // Update collection
        browserState.tabHistory.set(tabId, history);

        // Update the current tab data
        let tabData = browserState.tabs.get(tabId);
        if (tabData) {
            tabData.url = url;
            tabData.title = title || tabData.title || "";
            tabData.lastUpdate = timestamp;
            tabData.lastNavigation = {
                url,
                timestamp,
                type: transitionType
            };

            browserState.tabs.set(tabId, tabData);
        }

        // Notify about the navigation
        sendMessageWithErrorHandling({
            action: "tabNavigated",
            tabId,
            url,
            title,
            transitionType,
            timestamp
        });

        // Broadcast specific dwell time update if available
        if (dwellTimeMs) {
            globalThis.TabtopiaLogger.debug(`[DwellTime] Broadcasting dwellTime update for tab ${tabId}, url ${url}: ${dwellTimeMs}ms`);
            sendMessageWithErrorHandling({
                action: "dwellTimeUpdated",
                tabId,
                url,
                dwellTimeMs,
                timestamp: Date.now()
            });
        }

        // Handle different navigation types
        processNavigationType(tabId, url, transitionType, transitionQualifiers);
    } catch (error) {
        globalThis.TabtopiaLogger.error("Error recording navigation:", error);
    }
}

// Process navigation type and conditionally create edges
function processNavigationType(tabId, url, transitionType, transitionQualifiers) {
    // Create a base data object for all navigation types
    const baseData = {
        tabId,
        url,
        timestamp: Date.now(),
        transitionType,
        transitionQualifiers: transitionQualifiers || []
    };

    // Handle different types of navigation
    switch (transitionType) {
        case "link":
            // Process link navigation - this can create edges
            processLinkNavigation(tabId, url, baseData);
            break;

        case "typed":
            // Direct URL bar entry - no edge creation
            logNavigation(tabId, "typed_navigation", baseData);
            break;

        case "auto_bookmark":
            // Bookmark navigation - might create edge if we track bookmarks
            logNavigation(tabId, "bookmark_navigation", baseData);
            break;

        case "generated":
            // Auto-generated navigation - no edge needed usually
            logNavigation(tabId, "generated_navigation", baseData);
            break;

        default:
            // Other types - just log
            logNavigation(tabId, "other_navigation", baseData);
    }
}

// Helper to consistently log navigations
function logNavigation(tabId, type, data) {
    const activity = browserState.tabActivityLog.get(tabId) || { navigations: [] };
    if (!activity.navigations) activity.navigations = [];

    appendBounded(activity.navigations, {
        type,
        ...data,
        timestamp: Date.now()
    }, MAX_ACTIVITY_NAVIGATIONS);

    browserState.tabActivityLog.set(tabId, activity);
}

// Add this listener if it doesn't exist yet
chrome.tabs.onMoved.addListener((tabId, moveInfo) => {
    globalThis.TabtopiaLogger.debug(`Tab ${tabId} moved:`, moveInfo);

    chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError) return;

        // Update browserState to reflect tab move
        const tabData = browserState.tabs.get(tabId);
        if (tabData) {
            tabData.windowId = tab.windowId;
            tabData.index = tab.index;
            browserState.tabs.set(tabId, tabData);
        }

        // Notify UI about the move
        sendMessageWithErrorHandling({
            action: "tabMoved",
            tabId,
            moveInfo,
            tab
        });
    });
});

/**
 * Enhanced content extraction in background worker
 * Bypasses many content security restrictions that affect content scripts
 * @param {string} url - URL to extract content from
 * @param {Object} [opts]
 * @param {boolean} [opts.exactOnly] - Only read a tab whose URL matches exactly;
 *   skip the same-domain and history/bookmark fallbacks (which can return a
 *   DIFFERENT page's content). Used by the MCP get_tab_content path.
 * @returns {Promise<string>} - Extracted content or null
 */
async function extractTabContentInWorker(url, { exactOnly = false } = {}) {
    try {
        globalThis.TabtopiaLogger.debug("🔧 Worker extracting content for:", url);

        if (url.startsWith("chrome://") || url.startsWith("chrome-extension://") || url.startsWith("file://")) {
            globalThis.TabtopiaLogger.debug("⏭️ Skipping restricted URL in worker:", url);
            return null;
        }

        // Strategy 1: Compare complete URLs, including fragments and literal '*'.
        let tabs = (await chrome.tabs.query({})).filter(tab => tab.url === url);

        // Strategy 2: If exact match fails, try domain-based search
        // (skipped for exactOnly callers: a same-domain tab is not the tab
        // that was asked for)
        if (!exactOnly && (!tabs || tabs.length === 0)) {
            try {
                const urlObj = new URL(url);
                const domain = urlObj.hostname;
                const allTabs = await chrome.tabs.query({});
                tabs = allTabs.filter(tab => {
                    try {
                        return tab.url && new URL(tab.url).hostname === domain;
                    } catch (e) {
                        return false;
                    }
                });

                if (tabs.length > 0) {
                    globalThis.TabtopiaLogger.debug(`🔍 Worker found ${tabs.length} tabs for domain ${domain}`);
                }
            } catch (e) {
                globalThis.TabtopiaLogger.warn("Error in worker domain search:", e);
            }
        }

        // Strategy 3: If no tabs found, try to get content from history/bookmarks
        if (!tabs || tabs.length === 0) {
            if (exactOnly) return null; // the tab closed between caller's check and ours
            globalThis.TabtopiaLogger.debug("📚 No tabs found, trying metadata extraction in worker");
            return await extractContentFromMetadataInWorker(url);
        }

        const tab = tabs[0];
        globalThis.TabtopiaLogger.debug("🎯 Worker targeting tab:", tab.id, tab.url);

        try {
            // Enhanced content extraction script with worker privileges
            const results = await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => {
                    try {
                        let content = "";

                        // Strategy 1: Try semantic HTML5 elements first
                        const semanticSelectors = [
                            "main", "article", "section[role=\"main\"]",
                            "[role=\"main\"]", "[role=\"article\"]"
                        ];

                        for (const selector of semanticSelectors) {
                            const elements = document.querySelectorAll(selector);
                            for (const element of elements) {
                                if (element && element.innerText.trim().length > 300) {
                                    content = element.innerText.trim();
                                    break;
                                }
                            }
                            if (content) break;
                        }

                        // Strategy 2: Try content-specific selectors
                        if (!content) {
                            const contentSelectors = [
                                ".post-content", ".entry-content", ".content-body",
                                ".article-content", ".story-content", ".post-body",
                                "#content", "#main-content", ".main-content",
                                ".content", ".post", ".article"
                            ];

                            for (const selector of contentSelectors) {
                                const element = document.querySelector(selector);
                                if (element && element.innerText.trim().length > 200) {
                                    content = element.innerText.trim();
                                    break;
                                }
                            }
                        }

                        // Strategy 3: Smart body traversal with content filtering
                        if (!content && document.body) {
                            // Get all text nodes with smart filtering
                            const walker = document.createTreeWalker(
                                document.body,
                                NodeFilter.SHOW_TEXT,
                                {
                                    acceptNode: (node) => {
                                        const parent = node.parentElement;
                                        if (!parent) return NodeFilter.FILTER_REJECT;

                                        // Skip hidden elements
                                        const style = window.getComputedStyle(parent);
                                        if (style.display === "none" || style.visibility === "hidden" ||
                                            style.opacity === "0") {
                                            return NodeFilter.FILTER_REJECT;
                                        }

                                        // Skip elements that are likely not content
                                        const tag = parent.tagName.toLowerCase();
                                        if (["script", "style", "noscript", "nav", "header",
                                            "footer", "aside", "menu", "button"].includes(tag)) {
                                            return NodeFilter.FILTER_REJECT;
                                        }

                                        // Skip elements with navigation/UI class names
                                        const className = parent.className.toLowerCase();
                                        if (className.includes("nav") || className.includes("menu") ||
                                            className.includes("sidebar") || className.includes("ad") ||
                                            className.includes("banner") || className.includes("cookie")) {
                                            return NodeFilter.FILTER_REJECT;
                                        }

                                        return NodeFilter.FILTER_ACCEPT;
                                    }
                                }
                            );

                            let textContent = "";
                            let node;
                            let counter = 0;
                            const maxNodes = 8000; // Increased limit for worker

                            while ((node = walker.nextNode()) && counter < maxNodes) {
                                const text = node.textContent.trim();
                                if (text && text.length > 5) { // Filter out very short text
                                    textContent += text + " ";
                                }
                                counter++;
                            }

                            content = textContent.trim();
                        }

                        // Strategy 4: Enhanced metadata extraction
                        if (!content || content.length < 100) {
                            const metadataParts = [];

                            // Page title
                            if (document.title && document.title.length > 3) {
                                metadataParts.push(document.title);
                            }

                            // Meta description
                            const metaDesc = document.querySelector("meta[name=\"description\"]")?.content;
                            if (metaDesc && metaDesc.length > 10) {
                                metadataParts.push(metaDesc);
                            }

                            // Open Graph data
                            const ogTitle = document.querySelector("meta[property=\"og:title\"]")?.content;
                            const ogDesc = document.querySelector("meta[property=\"og:description\"]")?.content;
                            if (ogTitle && ogTitle !== document.title) metadataParts.push(ogTitle);
                            if (ogDesc && ogDesc !== metaDesc) metadataParts.push(ogDesc);

                            // Twitter Card data
                            const twitterTitle = document.querySelector("meta[name=\"twitter:title\"]")?.content;
                            const twitterDesc = document.querySelector("meta[name=\"twitter:description\"]")?.content;
                            if (twitterTitle && !metadataParts.includes(twitterTitle)) metadataParts.push(twitterTitle);
                            if (twitterDesc && !metadataParts.includes(twitterDesc)) metadataParts.push(twitterDesc);

                            // Main headings
                            const headings = document.querySelectorAll("h1, h2, h3");
                            for (const heading of Array.from(headings).slice(0, 5)) {
                                const headingText = heading.innerText.trim();
                                if (headingText.length > 5 && headingText.length < 200) {
                                    metadataParts.push(headingText);
                                }
                            }

                            // Key paragraphs (first few substantial paragraphs)
                            const paragraphs = document.querySelectorAll("p");
                            for (const p of Array.from(paragraphs).slice(0, 3)) {
                                const pText = p.innerText.trim();
                                if (pText.length > 50 && pText.length < 500) {
                                    metadataParts.push(pText);
                                }
                            }

                            if (metadataParts.length > 0) {
                                content = metadataParts.join(". ");
                            }
                        }

                        // Final validation and cleanup
                        if (content && content.length > 20) {
                            // Clean up the content
                            content = content
                                .replace(/\s+/g, " ") // Normalize whitespace
                                .replace(/\n{3,}/g, "\n\n") // Limit consecutive newlines
                                .trim();

                            return content;
                        } else {
                            return null;
                        }

                    } catch (err) {
                        return null;
                    }
                }
            });

            const extractedContent = results?.[0]?.result;

            if (extractedContent && extractedContent.length > 50) {
                globalThis.TabtopiaLogger.debug(`✅ Worker successfully extracted ${extractedContent.length} characters from tab ${tab.id}`);
                return extractedContent;
            } else {
                globalThis.TabtopiaLogger.debug("⚠️ Worker tab extraction insufficient, trying metadata fallback");
                return await extractContentFromMetadataInWorker(url);
            }

        } catch (scriptError) {
            globalThis.TabtopiaLogger.warn("🚫 Worker script injection failed:", scriptError.message);
            // Try metadata extraction as fallback
            return await extractContentFromMetadataInWorker(url);
        }

    } catch (error) {
        globalThis.TabtopiaLogger.error("💥 Worker content extraction error:", error);
        // Final fallback
        return await extractContentFromMetadataInWorker(url);
    }
}

/**
 * Read a bounded semantic projection of an exact open tab for the MCP bridge.
 * This deliberately returns labels and structure only: never input values,
 * selected text, passwords, or hidden DOM. The result is evidence for an agent,
 * not a selector/control protocol.
 * @param {number} tabId
 * @param {"outline"|"interactive"} view
 * @returns {Promise<Object>}
 */
async function extractStructuredTabView(tabId, view) {
    const results = await chrome.scripting.executeScript({
        target: { tabId },
        args: [view],
        func: (requestedView) => {
            const clean = (value, max = 240) => String(value || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, max);
            const visible = (element) => {
                if (!(element instanceof Element)) return false;
                const style = getComputedStyle(element);
                if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
                return element.getClientRects().length > 0;
            };
            const explicitName = (element) => {
                const labelledBy = clean(element.getAttribute("aria-labelledby"), 160);
                if (labelledBy) {
                    const label = labelledBy.split(/\s+/)
                        .map(id => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || "")
                        .join(" ");
                    if (clean(label)) return clean(label);
                }
                if (element.labels?.length) {
                    const label = Array.from(element.labels).map(item => item.innerText || item.textContent || "").join(" ");
                    if (clean(label)) return clean(label);
                }
                return clean(
                    element.getAttribute("aria-label") ||
                    element.getAttribute("alt") ||
                    element.getAttribute("title") ||
                    element.getAttribute("placeholder")
                );
            };
            const accessibleName = (element) => explicitName(element) || clean(element.innerText || element.textContent);
            const safeHref = (element) => {
                const raw = element.getAttribute("href");
                if (!raw) return "";
                try {
                    const parsed = new URL(raw, location.href);
                    return ["http:", "https:"].includes(parsed.protocol) ? parsed.href.slice(0, 500) : "";
                } catch (_error) {
                    return "";
                }
            };

            if (requestedView === "interactive") {
                const candidates = Array.from(document.querySelectorAll(
                    "a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=combobox], [role=tab], [role=menuitem]"
                )).filter(visible);
                const controls = candidates.slice(0, 150).map((element, index) => ({
                    index,
                    tag: element.tagName.toLowerCase(),
                    role: clean(element.getAttribute("role"), 40) || undefined,
                    type: clean(element.getAttribute("type"), 40) || undefined,
                    name: accessibleName(element) || "(unlabelled)",
                    href: safeHref(element) || undefined,
                    disabled: element.matches(":disabled") || element.getAttribute("aria-disabled") === "true" || undefined,
                    checked: ("checked" in element ? !!element.checked : element.getAttribute("aria-checked") === "true") || undefined,
                    required: ("required" in element ? !!element.required : element.getAttribute("aria-required") === "true") || undefined
                }));
                return {
                    controls,
                    available: candidates.length,
                    truncated: candidates.length > controls.length
                };
            }

            const headingNodes = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6, [role=heading]"))
                .filter(visible);
            const landmarkNodes = Array.from(document.querySelectorAll("main, nav, aside, header, footer, [role=main], [role=navigation], [role=complementary], [role=banner], [role=contentinfo], [role=search]"))
                .filter(visible);
            const linkNodes = Array.from(document.querySelectorAll("a[href]")).filter(visible);
            const tableNodes = Array.from(document.querySelectorAll("table")).filter(visible);
            const headings = headingNodes.slice(0, 80).map(element => ({
                level: Number(element.getAttribute("aria-level")) || Number(element.tagName.slice(1)) || 2,
                text: accessibleName(element)
            })).filter(item => item.text);
            const landmarks = landmarkNodes.slice(0, 40).map(element => ({
                role: clean(element.getAttribute("role"), 40) || ({
                    MAIN: "main", NAV: "navigation", ASIDE: "complementary",
                    HEADER: "banner", FOOTER: "contentinfo"
                }[element.tagName] || element.tagName.toLowerCase()),
                label: explicitName(element) || undefined
            }));
            const links = linkNodes.slice(0, 100).map(element => ({
                text: accessibleName(element) || "(unlabelled)",
                href: safeHref(element) || undefined
            })).filter(item => item.href);
            const tables = tableNodes.slice(0, 20).map(element => ({
                caption: clean(element.querySelector("caption")?.innerText || element.getAttribute("aria-label")) || undefined,
                rows: element.rows?.length || 0,
                columns: Math.max(0, ...Array.from(element.rows || []).slice(0, 20).map(row => row.cells.length)),
                headers: Array.from(element.querySelectorAll("th")).slice(0, 20).map(accessibleName).filter(Boolean)
            }));
            return {
                headings,
                landmarks,
                tables,
                links,
                available: {
                    headings: headingNodes.length,
                    landmarks: landmarkNodes.length,
                    tables: tableNodes.length,
                    links: linkNodes.length
                },
                truncated: headingNodes.length > headings.length || landmarkNodes.length > landmarks.length ||
                    tableNodes.length > tables.length || linkNodes.length > links.length
            };
        }
    });
    const content = results?.[0]?.result;
    if (!content) throw new Error(`unable to extract ${view} view`);
    return content;
}

/**
 * Extract content from metadata when direct extraction fails
 * Enhanced version for background worker
 * @param {string} url - URL to extract metadata for
 * @returns {Promise<string>} - Generated content based on metadata
 */
async function extractContentFromMetadataInWorker(url) {
    try {
        globalThis.TabtopiaLogger.debug("📊 Worker metadata extraction for:", url);

        let content = "";

        // Get history data for this URL
        const historyItems = await new Promise((resolve) => {
            chrome.history.search({ text: url, maxResults: 5 }, (results) => {
                resolve(results || []);
            });
        });

        // Get bookmarks for this URL
        const bookmarks = await new Promise((resolve) => {
            chrome.bookmarks.search({ url }, (results) => {
                resolve(results || []);
            });
        });

        // Extract from history titles
        if (historyItems.length > 0) {
            const historyTitles = historyItems
                .map(item => item.title)
                .filter(title => title && title !== "New Tab" && title.length > 3)
                .slice(0, 3);

            if (historyTitles.length > 0) {
                content += historyTitles.join(". ") + ". ";
            }
        }

        // Extract from bookmarks
        if (bookmarks.length > 0) {
            const bookmarkTitles = bookmarks
                .map(bookmark => bookmark.title)
                .filter(title => title && title !== "New Tab" && title.length > 3)
                .slice(0, 2);

            if (bookmarkTitles.length > 0) {
                content += bookmarkTitles.join(". ") + ". ";
            }
        }

        // Enhanced URL analysis
        try {
            const urlObj = new URL(url);
            const domain = urlObj.hostname.replace(/^www\./, "");
            const pathname = urlObj.pathname;
            const searchParams = urlObj.searchParams;

            // Extract search queries with better decoding
            const searchQueries = [];
            const searchKeys = ["q", "query", "search", "s", "term", "keyword"];
            for (const key of searchKeys) {
                const value = searchParams.get(key);
                if (value) {
                    try {
                        const decoded = decodeURIComponent(value);
                        if (decoded.length > 1 && decoded.length < 200) {
                            searchQueries.push(decoded);
                        }
                    } catch (e) {
                        // Ignore decode errors
                    }
                }
            }

            if (searchQueries.length > 0) {
                content += `Search queries: ${searchQueries.join(", ")}. `;
            }

            // Enhanced path analysis
            const pathSegments = pathname.split("/")
                .filter(segment => segment.length > 2)
                .filter(segment => !["www", "com", "org", "net", "html", "php", "asp", "jsp", "index"].includes(segment.toLowerCase()))
                .map(segment => segment.replace(/[-_]/g, " ").replace(/\.[a-z]+$/i, ""))
                .filter(segment => segment.length > 2)
                .slice(0, 5);

            if (pathSegments.length > 0) {
                content += `Content topics: ${pathSegments.join(", ")}. `;
            }

            // Domain context with better categorization
            const domainParts = domain.split(".");
            const mainDomain = domainParts.length > 1 ? domainParts[domainParts.length - 2] : domain;

            content += `This is content from ${domain}`;

            // Add context based on domain type
            if (domain.includes("github")) {
                content += ", a software development platform";
            } else if (domain.includes("stackoverflow") || domain.includes("stackexchange")) {
                content += ", a programming Q&A community";
            } else if (domain.includes("wikipedia")) {
                content += ", an online encyclopedia";
            } else if (domain.includes("reddit")) {
                content += ", a social discussion platform";
            } else if (domain.includes("youtube")) {
                content += ", a video sharing platform";
            } else if (domain.includes("news") || domain.includes("cnn") || domain.includes("bbc")) {
                content += ", a news publication";
            }

            content += ". ";

        } catch (e) {
            globalThis.TabtopiaLogger.warn("Error in worker URL analysis:", e);
        }

        // If still minimal content, create descriptive fallback
        if (content.trim().length < 100) {
            const domain = url.split("/")[2]?.replace(/^www\./, "") || "unknown";
            content = `This webpage from ${domain} contains content that could not be directly extracted. The page likely contains information relevant to the site's topic and purpose, and may include text, articles, or other content that would be useful for understanding the subject matter discussed on this domain.`;
        }

        globalThis.TabtopiaLogger.debug(`📊 Worker metadata extraction generated ${content.length} characters`);
        return content.trim();

    } catch (error) {
        globalThis.TabtopiaLogger.error("💥 Worker metadata extraction error:", error);
        // Ultimate fallback
        const domain = url.split("/")[2]?.replace(/^www\./, "") || "unknown";
        return `This is a webpage from ${domain} that contains content related to the site's topic and purpose.`;
    }
}

const HERO_IMAGE_EMERGENCY_LIMIT = 24;

async function persistHeroImageRecord(url, record) {
    await storageRepairReady;
    const stored = await chrome.storage.local.get(["heroImages"]);
    const nextStore = mergeHeroImageStore(stored.heroImages, url, record);
    try {
        await chrome.storage.local.set({ heroImages: nextStore });
    } catch (error) {
        if (!isStorageQuotaError(error)) throw error;

        // A legacy profile may already be exactly at quota. Replacing the
        // entire hero key with a small recent tail frees space without touching
        // bookmarks, summaries, tagged recall, or other user-authored state.
        const emergencyStore = mergeHeroImageStore(nextStore, url, record, {
            maxEntries: HERO_IMAGE_EMERGENCY_LIMIT
        });
        await chrome.storage.local.set({ heroImages: emergencyStore });
        globalThis.TabtopiaLogger.warn(`[Storage] Hero recall compacted to ${Object.keys(emergencyStore).length} pages after quota pressure`);
    }
}

async function repairStoragePressure() {
    const bytesBefore = await storageBytesInUse();
    const stored = await chrome.storage.local.get([
        "activeTabs",
        "browserState",
        "heroImages",
        "historyEntries"
    ]);

    let liveTabIds;
    try {
        liveTabIds = (await chrome.tabs.query({})).map(tab => tab.id).filter(Number.isFinite);
    } catch (error) {
        globalThis.TabtopiaLogger.warn("[Storage] live-tab lookup failed during repair; retaining bounded state by recency", error);
    }

    // Neither key has a consumer. Removing them first creates headroom for the
    // migration write on already-full profiles.
    const obsoleteKeys = ["activeTabs", "historyEntries"]
        .filter(key => stored[key] !== undefined);
    if (obsoleteKeys.length > 0) {
        await chrome.storage.local.remove(obsoleteKeys);
    }

    const savedState = stored.browserState && typeof stored.browserState === "object"
        ? stored.browserState
        : null;
    const compactedState = savedState
        ? compactBrowserState(savedState, { liveTabIds })
        : null;
    const legacyHeroes = savedState?.heroImages && typeof savedState.heroImages === "object"
        ? savedState.heroImages
        : {};
    const currentHeroes = stored.heroImages && typeof stored.heroImages === "object"
        ? stored.heroImages
        : {};
    const compactedHeroes = compactHeroImageStore({ ...legacyHeroes, ...currentHeroes });
    const updates = {};

    if (compactedState && JSON.stringify(compactedState) !== JSON.stringify(savedState)) {
        updates.browserState = compactedState;
    }

    if (Object.keys(legacyHeroes).length > 0
        || JSON.stringify(compactedHeroes) !== JSON.stringify(currentHeroes)) {
        updates.heroImages = compactedHeroes;
    }

    if (Object.keys(updates).length > 0) {
        await chrome.storage.local.set(updates);
    }

    // Without the live-tab list every key would look stale, so skip the prune
    // rather than wipe activity for tabs that are still open.
    let prunedTabKeys = 0;
    if (liveTabIds) {
        try {
            const staleKeys = staleTabActivityKeys(await storageKeys(), liveTabIds);
            if (staleKeys.length > 0) await chrome.storage.local.remove(staleKeys);
            prunedTabKeys = staleKeys.length;
        } catch (error) {
            TabtopiaLogger.warn("[Storage] stale tab-activity prune failed", error);
        }
    }

    const bytesAfter = await storageBytesInUse();
    const stateBytes = compactedState ? storageByteLength(compactedState) : 0;
    globalThis.TabtopiaLogger.info(
        `[Storage] Startup retention ${bytesBefore} → ${bytesAfter} bytes; `
        + `${stateBytes} browserState bytes, ${Object.keys(compactedHeroes).length} hero pages, `
        + `${prunedTabKeys} stale tab-activity keys removed`
    );
}

// getKeys (Chrome 130+) lists keys without reading the multi-MiB study values.
async function storageKeys() {
    if (typeof chrome.storage.local.getKeys === "function") return chrome.storage.local.getKeys();
    return Object.keys(await chrome.storage.local.get(null));
}

async function storageBytesInUse() {
    try {
        return await chrome.storage.local.getBytesInUse(null);
    } catch {
        return 0;
    }
}

// Coalesce the many per-event persistence calls (audio toggles, tab switches,
// activations, edge creation, etc.) into at most one disk write per throttle
// window. Previously every hot-path event did a full Map->object serialize +
// chrome.storage.local.set of the ENTIRE browserState — dozens of whole-state
// writes per minute on an active browser. All callers route through here; the
// 30s interval and explicit transitions still guarantee durability.
let pendingSaveTimer = null;
function saveStateToStorage() {
    if (pendingSaveTimer) return;
    pendingSaveTimer = setTimeout(() => {
        pendingSaveTimer = null;
        persistStateNow().catch(error => {
            globalThis.TabtopiaLogger.error("Error saving browserState:", error);
        });
        // Mirror the debounced save to the local MCP bridge: same trigger, so
        // the server's live-status snapshot is at most save-debounce stale
        // while the user is active. Fire-and-forget — the bridge being down
        // must never affect persistence.
        buildStatusSnapshot().then(pushSnapshot).catch(() => {});
    }, 2000);
}

/**
 * Build the trimmed live-status projection pushed to the MCP bridge.
 * Live window/tab truth comes from chrome.windows (browserState can lag or
 * hold dead tabs); enrichment (dwell, audio) comes from browserState. NOT the
 * full state: no hero images, no per-tab history — status, not corpus.
 */
async function buildStatusSnapshot() {
    const windows = await chrome.windows.getAll({ populate: true });

    const tabs = [];
    for (const win of windows) {
        for (const tab of win.tabs || []) {
            const activity = browserState.tabActivityLog.get(tab.id);
            const audio = browserState.tabAudioTracking.get(tab.id);
            const entry = {
                tabId: tab.id,
                windowId: win.id,
                title: tab.title || "",
                url: tab.url || "",
                active: tab.active,
                audible: tab.audible || false,
                isCurrentlyAudible: audio?.isCurrentlyAudible || false,
                totalAudioDuration: audio?.totalAudioDuration || 0,
                timeSpent: activity?.totalTimeSpent || browserState.tabs.get(tab.id)?.timeSpent || 0,
                lastAccessed: browserState.tabs.get(tab.id)?.lastAccessed || null
            };
            tabs.push(entry);
        }
    }

    const windowSummaries = windows.map(win => ({
        windowId: win.id,
        focused: win.focused,
        tabCount: (win.tabs || []).length
    }));
    const focused = selectLiveFocusedTab(
        tabs,
        windowSummaries,
        browserState.lastActive?.tabId
    );

    // Recent activity tail: newest navigations across all tabs. Bounded — the
    // full activity log stays local.
    const recentActivity = [];
    for (const [tabId, activity] of browserState.tabActivityLog) {
        for (const nav of activity.navigations || []) {
            recentActivity.push({ tabId, type: nav.type, url: nav.url, timestamp: nav.timestamp });
        }
    }
    recentActivity.sort((a, b) => b.timestamp - a.timestamp);

    return {
        ts: Date.now(),
        focused,
        windows: windowSummaries,
        tabs,
        recentActivity: recentActivity.slice(0, 50)
    };
}

/**
 * Save browserState to persistent storage (immediate write).
 * This ensures all incremental data (dwell time, relationships, activity) is preserved.
 */
async function persistStateNow() {
    await storageRepairReady;
    globalThis.TabtopiaLogger.debug("Saving bounded browserState to persistent storage...");

    let liveTabIds;
    try {
        liveTabIds = (await chrome.tabs.query({})).map(tab => tab.id).filter(Number.isFinite);
    } catch (error) {
        globalThis.TabtopiaLogger.warn("[Storage] live-tab lookup failed during save; retaining bounded state by recency", error);
    }

    // Serialize after the async lookup: a history deletion during that wait
    // must not be overwritten by a previously captured state snapshot.
    const rawState = serializeBrowserState();
    let stateToSave = compactBrowserState(rawState, { liveTabIds });
    try {
        await chrome.storage.local.set({
            browserState: stateToSave,
            lastStateSave: stateToSave.lastSaved
        });
    } catch (error) {
        if (!isStorageQuotaError(error)) throw error;

        // Only derived caches are sacrificed under emergency pressure. User
        // bookmarks, summaries, archive tags, and revisit identities remain.
        await chrome.storage.local.remove(["activeTabs", "historyEntries"]);
        const stored = await chrome.storage.local.get(["heroImages"]);
        const emergencyHeroes = compactHeroImageStore(stored.heroImages, { maxEntries: HERO_IMAGE_EMERGENCY_LIMIT });
        await chrome.storage.local.set({ heroImages: emergencyHeroes });

        stateToSave = compactBrowserState(serializeBrowserState(), {
            liveTabIds,
            maxBytes: 512 * 1024,
            maxTabs: 64,
            maxHistoryEntries: 16,
            maxEvents: 16,
            maxNavigations: 16,
            maxChildren: 8
        });
        await chrome.storage.local.set({
            browserState: stateToSave,
            lastStateSave: stateToSave.lastSaved
        });
        globalThis.TabtopiaLogger.warn(
            "[Storage] Emergency retention recovered quota; "
            + `${storageByteLength(stateToSave)} browserState bytes, ${Object.keys(emergencyHeroes).length} hero pages`
        );
    }

    globalThis.TabtopiaLogger.debug(`✅ browserState saved (${storageByteLength(stateToSave)} bytes)`);
}

function serializeBrowserState() {
    const state = {
        tabHistory: {},
        tabRelationships: {},
        tabActivityLog: {},
        tabAudioTracking: {},
        lastActive: browserState.lastActive,
        lastSaved: Date.now()
    };

    for (const [tabId, entries] of browserState.tabHistory) {
        state.tabHistory[tabId] = entries;
    }
    for (const [tabId, relationship] of browserState.tabRelationships) {
        state.tabRelationships[tabId] = relationship;
    }
    for (const [tabId, activity] of browserState.tabActivityLog) {
        state.tabActivityLog[tabId] = activity;
    }
    for (const [tabId, audio] of browserState.tabAudioTracking) {
        state.tabAudioTracking[tabId] = audio;
    }
    return state;
}

/**
 * Load browserState from persistent storage
 * This restores all incremental data when the browser starts
 */
function loadStateFromStorage() {
    try {
        globalThis.TabtopiaLogger.debug("Loading browserState from persistent storage...");

        chrome.storage.local.get(["browserState", "heroImages"], (result) => {
            if (chrome.runtime.lastError) {
                globalThis.TabtopiaLogger.error("Error loading browserState:", chrome.runtime.lastError);
                finishHistoryDeletionRestore();
                return;
            }

            // Restore bounded hero recall from its canonical top-level store.
            browserState.heroImages = new Map();
            Object.entries(compactHeroImageStore(result.heroImages)).forEach(([url, imageData]) => {
                browserState.heroImages.set(url, imageData);
            });
            globalThis.TabtopiaLogger.debug(`Restored ${browserState.heroImages.size} hero images`);

            const savedState = result.browserState;
            if (!savedState) {
                globalThis.TabtopiaLogger.debug("No saved browserState found, starting fresh");
                finishHistoryDeletionRestore();
                return;
            }

            globalThis.TabtopiaLogger.debug("Found saved browserState, restoring data...");

            // Restore tabHistory
            if (savedState.tabHistory) {
                browserState.tabHistory = new Map();
                Object.entries(savedState.tabHistory).forEach(([tabId, entries]) => {
                    browserState.tabHistory.set(parseInt(tabId), entries);
                });
                globalThis.TabtopiaLogger.debug(`Restored ${browserState.tabHistory.size} tab history entries`);
            }

            // Restore tabRelationships
            if (savedState.tabRelationships) {
                browserState.tabRelationships = new Map();
                Object.entries(savedState.tabRelationships).forEach(([tabId, relationship]) => {
                    browserState.tabRelationships.set(parseInt(tabId), relationship);
                });
                globalThis.TabtopiaLogger.debug(`Restored ${browserState.tabRelationships.size} tab relationships`);
            }

            // Restore tabActivityLog — canonical shape is an object per tab:
            //   { totalTimeSpent, firstSeen, lastTouch, events[], navigations[] }
            // Legacy Array values are wrapped into .events for backwards compat.
            if (savedState.tabActivityLog) {
                browserState.tabActivityLog = new Map();
                Object.entries(savedState.tabActivityLog).forEach(([tabId, activities]) => {
                    const id = parseInt(tabId);
                    if (activities && typeof activities === "object" && !Array.isArray(activities)) {
                        if (!Array.isArray(activities.events)) activities.events = [];
                        if (!Array.isArray(activities.navigations)) activities.navigations = [];
                        browserState.tabActivityLog.set(id, activities);
                    } else if (Array.isArray(activities)) {
                        browserState.tabActivityLog.set(id, {
                            totalTimeSpent: 0,
                            firstSeen: null,
                            lastTouch: null,
                            events: activities,
                            navigations: []
                        });
                    } else {
                        globalThis.TabtopiaLogger.warn(`[LoadState] Invalid activity log for tab ${tabId}, resetting to canonical shape`);
                        browserState.tabActivityLog.set(id, {
                            totalTimeSpent: 0,
                            firstSeen: Date.now(),
                            lastTouch: null,
                            events: [],
                            navigations: []
                        });
                    }
                });
                globalThis.TabtopiaLogger.debug(`Restored ${browserState.tabActivityLog.size} tab activity logs`);
            }

            // Restore tabAudioTracking
            if (savedState.tabAudioTracking) {
                browserState.tabAudioTracking = new Map();
                Object.entries(savedState.tabAudioTracking).forEach(([tabId, audioData]) => {
                    // Reset any ongoing audio sessions after restart (tab IDs change)
                    const restoredAudioData = {
                        ...audioData,
                        isCurrentlyAudible: false,
                        audioStartTime: null
                    };
                    browserState.tabAudioTracking.set(parseInt(tabId), restoredAudioData);
                });
                globalThis.TabtopiaLogger.debug(`Restored ${browserState.tabAudioTracking.size} audio tracking entries`);
            }

            // Restore lastActive if recent (within last hour)
            if (savedState.lastActive && savedState.lastSaved) {
                const timeSinceSave = Date.now() - savedState.lastSaved;
                if (timeSinceSave < 3600000) { // 1 hour
                    browserState.lastActive = savedState.lastActive;
                    globalThis.TabtopiaLogger.debug("Restored lastActive tab state");
                }
            }

            finishHistoryDeletionRestore();
            globalThis.TabtopiaLogger.debug("✅ browserState restoration complete");
        });

    } catch (error) {
        globalThis.TabtopiaLogger.error("Error in loadStateFromStorage:", error);
        finishHistoryDeletionRestore();
    }
}

function createRefreshIndicator() {
    // Check if it already exists
    let indicator = document.getElementById("refresh-indicator");
    if (indicator) return indicator;

    // ... creates DOM element ...

    return indicator; // ❌ Returns DOM element without show/hide methods
}

// Enhanced content extraction with pure innerText approach
function extractContentFromPage() {
    let content = "";

    // Phase 1: Try semantic elements (keep current approach)
    const semanticSelectors = [
        "main", "article", "section[role=\"main\"]",
        "[role=\"main\"]", "[role=\"article\"]"
    ];

    for (const selector of semanticSelectors) {
        const element = document.querySelector(selector);
        if (element && element.innerText.trim().length > 300) {
            content = element.innerText.trim();
            globalThis.TabtopiaLogger.debug(`✅ Found content via ${selector}: ${content.length} chars`);
            break;
        }
    }

    // Phase 2: Content-specific selectors (if needed)
    if (!content) {
        const contentSelectors = [
            ".post-content", ".entry-content", ".article-content",
            "#content", "#main-content", ".content"
        ];

        for (const selector of contentSelectors) {
            const element = document.querySelector(selector);
            if (element && element.innerText.trim().length > 200) {
                content = element.innerText.trim();
                break;
            }
        }
    }

    // Phase 3: Simple text cleaning (no HTML regex needed!)
    if (content) {
        content = content
            .replace(/\s+/g, " ")                    // Normalize whitespace
            .replace(/[^\x00-\x7F\u00C0-\u017F]/g, " ")  // Basic char filtering
            .trim();
    }

    return content;
}

/**
 * Periodic callback to update dwell time based on audio listening
 * Runs every 2 minutes to credit background audio listening as engagement
 */
function updateAudioBasedDwellTime() {
    const currentTime = Date.now();
    let updatesCount = 0;

    globalThis.TabtopiaLogger.debug("[AudioDwellTime] Starting periodic audio-based dwell time update");

    // Get currently active tab to exclude from background audio processing
    const activeTabId = browserState.lastActive?.tabId;

    browserState.tabAudioTracking.forEach((audioData, tabId) => {
        // Skip if no audio is playing
        if (!audioData.isCurrentlyAudible || !audioData.audioStartTime) {
            return;
        }

        // Skip the currently active tab (already tracked by normal dwell time)
        if (tabId === activeTabId) {
            globalThis.TabtopiaLogger.debug(`[AudioDwellTime] Skipping active tab ${tabId}`);
            return;
        }

        // Calculate audio session duration since last update
        const sessionDuration = currentTime - audioData.audioStartTime;

        // Only process if significant listening time (> 30 seconds)
        if (sessionDuration < 30000) {
            return;
        }

        // Get tab data and history
        const tabData = browserState.tabs.get(tabId);
        const tabHistory = browserState.tabHistory.get(tabId);

        if (!tabData || !tabHistory || tabHistory.length === 0) {
            globalThis.TabtopiaLogger.warn(`[AudioDwellTime] No tab data/history for tab ${tabId}`);
            return;
        }

        // Update the most recent navigation entry with audio-based dwell time
        const mostRecentEntry = tabHistory[0];
        const currentDwellTime = mostRecentEntry.dwellTimeMs || 0;
        const audioContribution = Math.min(sessionDuration, 120000); // Cap at 2 minutes per update
        const newDwellTime = currentDwellTime + audioContribution;

        // Update the entry
        const updatedEntry = {
            ...mostRecentEntry,
            dwellTimeMs: newDwellTime,
            dwellTimeUpdated: currentTime,
            audioContribution: (mostRecentEntry.audioContribution || 0) + audioContribution
        };

        // Replace the entry in history
        tabHistory[0] = updatedEntry;
        browserState.tabHistory.set(tabId, tabHistory);

        // Reset audio start time to prevent double-counting
        audioData.audioStartTime = currentTime;
        browserState.tabAudioTracking.set(tabId, audioData);

        globalThis.TabtopiaLogger.debug(`[AudioDwellTime] Updated tab ${tabId}: +${audioContribution}ms audio dwell time (total: ${newDwellTime}ms)`);

        // Broadcast the dwell time update
        sendMessageWithErrorHandling({
            action: "dwellTimeUpdated",
            tabId,
            url: mostRecentEntry.url,
            dwellTimeMs: newDwellTime,
            audioContribution,
            timestamp: currentTime
        });

        updatesCount++;
    });

    if (updatesCount > 0) {
        globalThis.TabtopiaLogger.debug(`[AudioDwellTime] Updated ${updatesCount} tabs with audio-based dwell time`);
        saveStateToStorage(); // Persist the updates
    } else {
        globalThis.TabtopiaLogger.debug("[AudioDwellTime] No background audio tabs to update");
    }
}
