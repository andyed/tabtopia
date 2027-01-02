/**
 * Rows are reusable space, not window identities. Pack the collected intervals
 * once at fit scale so zooming/panning cannot change their row assignment.
 * Gap/minSpan reserve room for favicon targets at the widest scale. History
 * without window provenance and undated records remain separate.
 */
export function packTrailSegments(segments, { gap = 0, minSpan = 0 } = {}) {
  const rows = [];
  const ends = [];
  const dated = segments.filter(segment => segment.startTime != null && !segment.separate)
    .sort((a, b) => a.startTime - b.startTime || a.id.localeCompare(b.id));
  for (const segment of dated) {
    const end = Math.max(segment.endTime ?? segment.startTime, segment.startTime + minSpan);
    let index = ends.findIndex(previous => previous + gap < segment.startTime);
    if (index < 0) { index = rows.length; rows.push([]); }
    rows[index].push(segment);
    ends[index] = end;
  }
  for (const segment of segments.filter(item => item.startTime == null || item.separate)) rows.push([segment]);
  return rows;
}
