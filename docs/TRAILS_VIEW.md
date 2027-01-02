# Trails: the current browsing model in time and windows

The standalone Graph destination is now Trails. `graph.html` remains the route so existing view links and shared recall queries continue to work. Home/Treemap and the graph embedded in Sessions keep their roles.

## Architecture

- `src/background.js` remains the owner of browser state and bounded tab telemetry.
- `src/newtab/trails-controller.js` reads normal, non-private live windows, the shared recent-history cache, Chrome visit provenance, and background state. It creates the canonical `createBrowsingSnapshot` and projects it through `buildBrowsingTrails`. Browser events trigger a debounced refresh; in-flight results are serialized and stale range results discarded. Visit enrichment is cached in page memory for at most 30 seconds (500 entries), invalidated on history changes or explicit Refresh, and never persisted.
- `src/lib/browsing-trails.js` is a pure, non-mutating projection. It retains individual timestamped occurrences instead of collapsing the timeline to one node per URL. Current-tab markers, navigations, focus/departure records, and Chrome visits retain their evidence.
- `src/newtab/trails-view.js` owns selection, hover, grouping, and time viewport. It never collects or stores browsing history. Browser actions are callbacks handled by `graph.js` after explicit user input.
- `src/lib/trail-detail.js` derives semantic detail and lossless display aggregates from the visible time span. `trail-layout.js` packs window/activity segments independently of that detail level.
- The shared recall controller still provides search over browsing sources. `graph-renderer.js` remains available to Sessions.

## Window identity and packed rows

Rows have no permanent labels or window identity. Window segments carry their own start date/time when there is room; narrow segments retain an accessible selection target and full tooltip. Non-overlapping segments reuse a row, with favicon-target clearance at fit scale. Packing is calculated across the collected range, independently of the zoom viewport, so zoom and pan preserve row placement. Activities use the same packing. Unattributed history and undated records stay separate.

Window labels show the start of their available recorded activity, computed before range/display filtering; they do not claim an unrecorded window creation time. A window segment contains the trails of tabs **currently in that window**. A tab move changes the current container of its trail. Historical window identity is asserted only when the original event recorded it. The view does not invent a reconstruction of previous window membership.

Chrome URL-only history stays in a separate lane even when that URL is open in a tab. Current markers reflect the tab's last recorded activity; missing timestamps are shown separately, never replaced with "now." Private-window and stale tab telemetry are filtered before projection. Current tabs are live state, so clearing history does not close them or hide their current markers.

## Activity evidence and limits

Activities reuse canonical browsing neighborhoods: recorded tab spawn/referrer relationships plus bounded temporal proximity. Episodes split at 30-minute pauses. These are inferred browsing groups, not claimed user tasks. Relationship links retain page scope; they do not assert that two particular occurrences caused one another. The canonical neighborhood relationship horizon is 24 hours and its page-node budget is 200, even when a longer history period is selected. Events beyond that relationship budget still appear in Trails.

Collection reads at most 500 recent history URLs and the latest 64 visits per URL within the selected range. Background retention is separately bounded (50 tab history entries, 48 activity events, 48 navigations, and 24 relationship children). The projection caps the display at 6,000 events while preserving current-tab markers; coverage reports omissions. Favicon borders use weight and color to show relative activity at a fixed icon size; numeric count badges are deliberately absent. Longer activity stretches have a connecting line behind their favicons, not a separate row of empty boxes. History summaries show date ranges rather than treating elapsed calendar time as browsing duration. All events remain individually available in the page list. A side column for undated live tabs appears only when needed, labeled Open tabs.

A successful empty visit lookup removes a cached history candidate; a failed lookup can fall back to the cached latest visit with partial coverage noted. History deletion also purges the corresponding retained background trails. Data stays in existing browser/extension sources; this feature adds no analytics, network enrichment, or persistent history store. Favicons use Chrome's local favicon cache.

## Semantic zoom

The visible viewport duration selects the representation, independently of the history-range dropdown:

- Up to two hours: individual occurrences, including repeated visits and returns.
- Two hours to three days: representative favicons for consecutive visits to the same site within an activity.
- Beyond three days: compact activity strokes with representative favicons; border weight and color convey intensity without count badges or empty boxes.

These are initial tuning thresholds, with an 8% hysteresis band to avoid flickering between levels during small wheel reversals. All input paths share the same policy: wheel, keyboard, toolbar zoom, Fit, and completed range changes. Each mark retains the exact IDs it represents. Target collisions can still combine dense records at any level; the pinned page list exposes every member. Unknown-time open tabs remain separate favicons.

Semantic zoom never changes canonical activities, window IDs, colors, start-time labels, or packed row assignment. Event pins keep their event ID; aggregate pins keep the exact selected ID set rather than adopting the members of whatever summary happens to occupy the same pixels next. Offscreen pins retain their details. Keyboard focus follows a surviving representation of the same event, falling back to the timeline when it leaves the viewport.

The preview row identifies pages through favicons, site names/titles, and timestamps. In its idle state it shows the pinned selection or visible records. Aggregates use actual site names in their titles and tooltips. Permanent instructions for basic scrolling, selecting, and clicking are omitted; controls, focus/selection feedback, and accessible labels carry those affordances.

## Interaction

Windows and Activities are alternate segment groupings of the same records. A history-range change recollects data; zoom/pan changes only the displayed viewport. Hover is temporary, selection is pinned, and neither activates a browser page. Page rows retain hover/focus previews and click-to-pin inspection, without a separate Open page or Go to tab button. Window switching remains an explicit inspector action.

Over the timeline, horizontal wheel/trackpad scrolling pans time and vertical scrolling zooms around the pointer. Shift-wheel also pans horizontally. On narrow screens horizontal scrolling first reveals the clipped timeline; outside the timeline the page scrolls normally. Controls support keyboard input. A focusable timeline accepts Left/Right to pan, +/− to zoom, and Home to fit; buttons provide the same actions without dragging. Narrow layouts retain the complete timeline in its own horizontal scrolling region and stack the details beneath it. Search temporarily replaces the view; Escape restores it with selection and viewport intact.

## Search chronology

The shared search renderer embeds a compact favicon timeline above its ranked
result list in every view. There is no timeline/list mode switch. It projects
the same result IDs, enriching only those URLs with Chrome visit timestamps;
bookmark creation and archive timestamps are never presented as visits. Pages
without dated browsing evidence stay in the list. Visit evidence stays in page
memory and is invalidated on query changes and history removal.

`src/lib/search-timeline.js` builds occurrences and packs projected favicon
targets into the minimum rows needed for collisions. Unlike the full Trails
window layout, these rows are presentation space that can repack as the search
viewport changes. Semantic zoom reuses Trails' visible-span policy. Grouping
is within each matching page, preserving repeat visits and exact member IDs.
`src/newtab/search-timeline.js` owns only this viewport, temporary inspection,
and frozen event pins; it cannot change the query or ranked results.

Timeline hover/focus highlights its corresponding result. Hovering or focusing
a result highlights its occurrences. Selection remains pinned while inspecting
another result or zooming offscreen. List links retain their existing open/switch
behavior. Wheel, keyboard and button controls use the same pan/zoom path, and
there is no added instructional footer or page-opening button. Async visit
responses are generation-checked so old queries cannot replace the new view.

## Verification

- Pure model tests cover repeated visits, distinct current windows, activity evidence, missing timestamps, unsafe URLs, unknown window attribution, stable IDs, caps, and immutable inputs.
- Controller tests cover partial source failure, private/stale telemetry filtering, visit bounds, concurrent range changes, empty provenance, and teardown.
- Detail/layout tests cover span transitions and hysteresis, successive-window packing, activity/site/occurrence representations, collision reachability, and immutability.
- Playwright tests exercise an isolated Chromium profile with real windows and tabs plus deterministic empty, dense, hostile-text, and Unicode fixtures. They check window switching, explicit page actions, grouping, zoom, keyboard, responsive layout, recall-search restoration, and the retained Sessions graph.
- Semantic-zoom browser checks cross all three levels using real wheel input, preserve window placement and event/aggregate pins, follow keyboard focus, and verify offscreen selections and the unchanged collection range.

No extension release or live-profile reload is implied by these tests.
