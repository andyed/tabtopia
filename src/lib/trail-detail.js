const HOUR = 60 * 60 * 1000;
const VISIT_SPAN = 2 * HOUR;
const OVERVIEW_SPAN = 72 * HOUR;
const ACTIVITY_GAP = HOUR / 2;

// Representation follows visible time, never the collection-range dropdown.
// A small dead band prevents wheel jitter from flipping representations.
export function trailDetailLevel(span, previous) {
  if (previous === "visits" && span <= VISIT_SPAN * 1.08) return "visits";
  if (previous === "overview" && span >= OVERVIEW_SPAN * .92) return "overview";
  if (previous === "activities" && span > VISIT_SPAN * .92 && span <= OVERVIEW_SPAN * 1.08) return "activities";
  return span <= VISIT_SPAN ? "visits" : span > OVERVIEW_SPAN ? "overview" : "activities";
}

function site(event) {
  try { return new URL(event.url).hostname; } catch { return event.url; }
}

/**
 * Lossless presentation of one window/activity segment. Every visible dated
 * occurrence belongs to exactly one mark. No canonical IDs or memberships are
 * rewritten. Missing timestamps are rendered separately by the view.
 */
export function buildTrailMarks(events, { start, end, width, level }) {
  const visible = events.filter(event => event.timestamp != null && event.timestamp >= start && event.timestamp <= end)
    .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
  const groups = [];
  for (const event of visible) {
    const previous = groups.at(-1)?.at(-1);
    const sameActivity = previous && previous.activityId === event.activityId
      && previous.laneId === event.laneId && event.timestamp - previous.timestamp <= ACTIVITY_GAP;
    const combine = level === "overview" ? sameActivity
      : level === "activities" && sameActivity && site(previous) === site(event);
    if (combine) groups.at(-1).push(event);
    else groups.push([event]);
  }
  const pixels = timestamp => Math.max(0, Math.min(width, (timestamp - start) / Math.max(1, end - start) * width));
  const geometry = members => {
    const from = pixels(members[0].timestamp), to = pixels(members.at(-1).timestamp);
    const targetWidth = level === "overview" ? Math.max(40, to - from) : 40;
    const center = Math.max(targetWidth / 2, Math.min(width - targetWidth / 2, (from + to) / 2));
    return { center, targetWidth, spanWidth: to - from };
  };
  const marks = [];
  for (const members of groups) {
    const next = { events: members, ...geometry(members) };
    const previous = marks.at(-1);
    // Only resolve target collisions after the semantic grouping. Dense bursts
    // still expose every member in the pinned page list, at every level.
    if (previous && next.center - next.targetWidth / 2 < previous.center + previous.targetWidth / 2 + 4) {
      previous.events.push(...members);
      Object.assign(previous, geometry(previous.events));
    } else marks.push(next);
  }
  return marks;
}
