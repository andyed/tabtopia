// Exposure slot for the gated next-tab model on Home.
//
// Treatment: when the model's top open tab clears the confidence threshold it
// is shown under "Likely next". In quiet mode with no recommendations it takes
// the focal slot. Otherwise (Continuation, or any Home whose own section is
// folded under "Your other routes") it leads the page, where it can be seen.
// Control: Home is unchanged. Both arms count an impression on the same
// condition, so the comparison is over the same moments.
//
// The slot is decided once per page, at the first content paint (the last view
// when there is one, otherwise the first live render), and kept for
// the page's lifetime: a prediction that arrives after the user can already
// see Home never moves a control under the hand. A page that does not get the
// slot records one content-free reason.

export const LIKELY_TAB_FOCAL_LABEL = "Likely next";
const QUIET_LIST_LENGTH = 6;
const SURFACE_BY_MODE = { quiet: "home", engaged: "home-continuation" };

export function createLikelyTabSlot({ send, request = null }) {
  const slot = {
    status: "pending",
    arm: null,
    likely: null,
    decided: false,
    failed: false,
    surface: null,
    eligible: false,
    impressionSent: false,
    selectionSent: false,
    shownActions: [],
    send,
    recordSelection(action) {
      if (!slot.eligible || slot.selectionSent || !slot.impressionSent) return false;
      const index = slot.shownActions.findIndex(shown => sameAction(shown, action));
      if (index < 0) return false;
      slot.selectionSent = true;
      const tabId = readTabId(action?.target);
      post(slot, {
        kind: "selection",
        displayedRank: index + 1,
        tabId: action?.verb === "switch" && Number.isInteger(tabId) ? tabId : undefined
      });
      return true;
    },
    recordHeaderSelection(action) {
      if (!slot.eligible || slot.selectionSent || !slot.impressionSent) return false;
      slot.selectionSent = true;
      const tabId = readTabId(action?.target);
      post(slot, {
        kind: "header-selection",
        tabId: action?.verb === "switch" && Number.isInteger(tabId) ? tabId : undefined
      });
      return true;
    }
  };
  slot.ready = Promise.resolve()
    .then(() => request || send({ action: "getLikelyTab" }))
    .then(response => {
      if (response?.success) {
        slot.arm = response.arm === "treatment" || response.arm === "control" ? response.arm : null;
        slot.likely = validLikely(response.likely);
      } else {
        slot.failed = true;
      }
    })
    .catch(() => { slot.failed = true; })
    .finally(() => { slot.status = "ready"; });
  return slot;
}

export function applyLikelyTab(slot, model) {
  if (!slot || !model || (model.loading && !model.stale) || model.freshOverride) return model;
  const actions = Array.isArray(model.actions) ? model.actions : [];
  // The last view holds the recommendations' space without showing them.
  const featured = [model.featuredItems, model.stale ? model.pendingFeatured : null]
    .find(items => Array.isArray(items) && items.length > 0) || [];
  if (!slot.decided) {
    if (model.error) return model;
    slot.decided = true;
    slot.surface = SURFACE_BY_MODE[model.mode] || null;
    const reason = skipReason(slot, model.mode, actions.length + featured.length);
    slot.eligible = !reason;
    if (reason && reason !== "off") post(slot, { kind: "skip", mode: model.mode, reason });
  }
  if (!slot.eligible) return model;

  const treatment = slot.arm === "treatment";
  const others = treatment ? actions.filter(action => !targetsTab(action, slot.likely)) : actions;
  const likely = treatment ? [likelyAction(slot.likely)] : [];
  const leads = model.mode !== "quiet" || featured.length > 0;
  // Displayed order, so a selection in either arm has a comparable rank.
  slot.shownActions = leads
    ? [...likely, ...featured, ...activityActions(model), ...others]
    : [...likely, ...others].slice(0, QUIET_LIST_LENGTH);
  if (!slot.impressionSent) {
    slot.impressionSent = true;
    post(slot, { kind: "impression" });
  }
  if (!treatment) return model;
  return leads
    ? { ...model, actions: others, likelyLead: likely[0], focalLabel: LIKELY_TAB_FOCAL_LABEL }
    : { ...model, actions: [...likely, ...others], focalLabel: LIKELY_TAB_FOCAL_LABEL };
}

function skipReason(slot, mode, destinationCount) {
  if (!slot.surface) return "mode";
  if (slot.status !== "ready") return "late";
  if (slot.failed) return "unavailable";
  if (!slot.arm) return "off";
  if (!slot.likely) return "no-prediction";
  if (!slot.likely.labeled) return "low-confidence";
  return mode === "quiet" && destinationCount === 0 ? "empty" : "";
}

function activityActions(model) {
  const activity = model.mode === "engaged" ? model.primaryActivity : null;
  const action = activity?.action || activity;
  return action?.target ? [action] : [];
}

function sameAction(left, right) {
  if (left?.id && left.id === right?.id) return true;
  const leftTab = readTabId(left?.target);
  if (leftTab !== null && leftTab === readTabId(right?.target)) return true;
  return Boolean(left?.target?.url) && left.target.url === right?.target?.url;
}

function likelyAction(likely) {
  return {
    id: `likely-tab:${likely.tabId}`,
    verb: "switch",
    title: likely.title,
    domain: likely.domain,
    target: { tabId: likely.tabId, windowId: likely.windowId, url: likely.url, title: likely.title, open: true },
    sources: ["open"],
    reasons: []
  };
}

function targetsTab(action, likely) {
  const target = action?.target;
  if (!target || typeof target !== "object") return false;
  return readTabId(target) === likely.tabId || (Boolean(likely.url) && target.url === likely.url);
}

function readTabId(target) {
  if (Number.isInteger(target?.tabId)) return target.tabId;
  return Number.isInteger(target?.id) ? target.id : null;
}

function validLikely(raw) {
  if (!raw || !Number.isInteger(raw.tabId) || !Number.isInteger(raw.windowId)) return null;
  return {
    tabId: raw.tabId,
    windowId: raw.windowId,
    url: typeof raw.url === "string" ? raw.url : "",
    title: typeof raw.title === "string" && raw.title ? raw.title : "Open tab",
    domain: typeof raw.domain === "string" ? raw.domain : "",
    labeled: raw.labeled === true
  };
}

function post(slot, fields) {
  Promise.resolve()
    .then(() => slot.send({ action: "recordPredictionExposure", surface: slot.surface, arm: slot.arm, labeled: true, ...fields }))
    .catch(() => {});
}
