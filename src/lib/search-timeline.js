import { buildTrailMarks } from "./trail-detail.js";
import { packTrailSegments } from "./trail-layout.js";

// Bookmark creation and archive timestamps are not browsing occurrences.
// A successful empty visits response is authoritative; a failed lookup retains
// the result's known last visit. Timestamp IDs survive that enrichment.
export function searchTimelineEvents(results, visits = new Map(), { since = 0, now = Date.now() } = {}) {
  const events = [];
  for (const result of results) {
    const dated = new Map();
    const add = (timestamp, kind) => {
      if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp < since || timestamp > now) return;
      if (!dated.has(timestamp)) dated.set(timestamp, {
        id: JSON.stringify([result.id, timestamp]), resultId: result.id,
        timestamp, kind, url: result.url, title: result.title,
        laneId: result.id, activityId: result.id
      });
    };
    if (visits.has(result.id)) {
      for (const visit of visits.get(result.id)) add(visit.visitTime, "Visited");
    } else add(result.historyLastVisitedAt, "Visited");
    if (result.open) add(result.lastAccessed, "Active");
    events.push(...dated.values());
  }
  return events.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
}

export function searchTimelineExtent(events) {
  if (!events.length) return null;
  let start = Infinity, end = -Infinity;
  for (const event of events) {
    start = Math.min(start, event.timestamp);
    end = Math.max(end, event.timestamp);
  }
  const padding = Math.max(30000, (end - start) * .04);
  return { start: start - padding, end: end + padding };
}

export function searchTimelineRows(events, viewport, width, level) {
  const pages = new Map();
  for (const event of events) {
    if (!pages.has(event.resultId)) pages.set(event.resultId, []);
    pages.get(event.resultId).push(event);
  }
  const marks = [...pages.values()].flatMap(page => buildTrailMarks(page, { ...viewport, width, level }));
  return packTrailSegments(marks.map(mark => ({ ...mark, id: mark.events[0].id,
    startTime: mark.center - mark.targetWidth / 2, endTime: mark.center + mark.targetWidth / 2
  })), { gap: 4 });
}
