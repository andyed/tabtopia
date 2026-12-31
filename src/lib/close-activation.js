// Closing the active tab makes Chrome activate a neighbour. That activation is
// Chrome's choice, not the person's, so the next-tab study must not score it.
//
// "The previous tab is gone" is not enough to tell: someone can switch A -> B
// and then close A. The order decides it: B was activated by the close only if
// it was activated at or after A's removal.
const MAX_ENTRIES = 64;

export class CloseActivationTracker {
    constructor() {
        this.sequence = 0;
        this.closed = new Map();
        this.activated = new Map();
    }

    noteClosed(tabId) { this.note(this.closed, tabId); }

    /** Call from activation and window-focus events only, not page loads. */
    noteActivated(tabId) { this.note(this.activated, tabId); }

    activatedByClose(sourceTabId, actualTabId) {
        const closedAt = this.closed.get(sourceTabId);
        const activatedAt = this.activated.get(actualTabId);
        return closedAt !== undefined && activatedAt !== undefined && activatedAt > closedAt;
    }

    note(map, tabId) {
        if (!Number.isInteger(tabId)) return;
        map.delete(tabId);
        map.set(tabId, ++this.sequence);
        if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
    }
}
