import type { FeatureCollection, MultiPolygon } from "geojson";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
import { fetchCounties, harrisFeature } from "../county";
import { guardReports, guardSwath } from "../data/guard";
import type { ReportsFile, StormsIndex, SwathFile } from "../data/types";
import { formatCount, formatMetric } from "../format";
import { RULER } from "../ruler";
import { ErrorState, LoadingState } from "../shell/states";
import { useLoad } from "../state/load";
import { useAllFiles } from "../state/pairs-all";
import { useTheme } from "../state/theme";
import { BASEMAP_CREDIT, type Theme } from "../storms/map/layers";
import { MapNote } from "../storms/map/map-note";
import { RulerLegend } from "../storms/map/ruler-legend";
import { useMap } from "../storms/map/use-map";
import "../styles/map.css";
import { ScopeSelect } from "./try";
import { COMPARE_PRESETS, compareDelta, defaultComparePair } from "./compare-data";

const SWATH_FILE = "swath.geojson";

function formatSignedInt(value: number | null): string {
  if (value === null) return "\u2014";
  const sign = value > 0 ? "+" : "";
  return `${sign}${formatCount(value)}`;
}

export function formatSignedFloat(value: number | null, digits: number, unit = ""): string {
  if (value === null) return "\u2014";
  const rounded = Number(value.toFixed(digits));
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${rounded.toFixed(digits)}${unit}`;
}

/** One side of the compare: the date's swath and optional reports through the shared file cache, drawn on its own map. */
function useSide(
  index: StormsIndex,
  date: string,
  theme: Theme,
  outlines: FeatureCollection<MultiPolygon> | null,
  showReports: boolean,
  hidden: ReadonlySet<number>,
  navigation = true,
) {
  const storm = index.storms.find((s) => s.storm_date === date);
  const load = useAllFiles<SwathFile>(storm ? [storm.files.swath] : [], guardSwath, index.run_time);
  const reportsLoad = useAllFiles<ReportsFile>(
    storm && showReports ? [storm.files.reports] : [],
    guardReports,
    index.run_time,
  );
  const swath = load.status === "ready" ? (load.data[0] ?? null) : null;
  const reports = showReports && reportsLoad.status === "ready" ? (reportsLoad.data[0] ?? null) : null;
  const countyData = useMemo(() => (outlines !== null ? harrisFeature(outlines) : null), [outlines]);
  // The page prints one credit for both maps: a failed side would hide the credit of its own map.
  const map = useMap(theme, { navigation, attribution: false, onReady: (next) => next.fit(null) });
  useEffect(() => {
    if (map.ready) map.handle.current?.setData(swath, reports, countyData);
  }, [map.ready, swath, reports, countyData]);
  useEffect(() => {
    if (map.ready) map.handle.current?.setCounties(outlines);
  }, [map.ready, outlines]);
  useEffect(() => {
    if (!map.ready || !map.handle.current) return;
    map.handle.current.setLayerVisible("reports", showReports);
    for (const m of RULER) {
      map.handle.current.setClassVisible(m.threshold_mm, !hidden.has(m.threshold_mm));
    }
  }, [map.ready, showReports, hidden]);
  const error = map.error ?? (load.status === "error" ? load.error : null);
  const retry = map.error ? map.retry : load.retry;
  return { ...map, reports: reportsLoad, error, retry, loading: load.status !== "ready" && load.status !== "error" && load.showLoading };
}

export function Compare({ index }: { index: StormsIndex }) {
  const initialPair = useMemo(() => defaultComparePair(index.storms), [index.storms]);
  const [dateA, setDateA] = useState(initialPair[0]);
  const [dateB, setDateB] = useState(initialPair[1]);
  const [split, setSplit] = useState(50);
  const [showReports, setShowReports] = useState(false);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const { resolved: theme } = useTheme();
  const metro = useLoad("counties", fetchCounties);
  const outlines = metro.status === "ready" ? metro.data : null;
  const a = useSide(index, dateA, theme, outlines, showReports, hidden, true);
  const b = useSide(index, dateB, theme, outlines, showReports, hidden, false);
  const swipeId = useId();

  const toggleClass = useCallback((thresholdMm: number) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(thresholdMm)) next.delete(thresholdMm);
      else next.add(thresholdMm);
      return next;
    });
  }, []);

  const stormA = useMemo(() => index.storms.find((s) => s.storm_date === dateA), [index.storms, dateA]);
  const stormB = useMemo(() => index.storms.find((s) => s.storm_date === dateB), [index.storms, dateB]);
  const delta = useMemo(() => compareDelta(stormA, stormB), [stormA, stormB]);
  const availablePresets = useMemo(() => {
    const byDate = new Set(index.storms.map((s) => s.storm_date));
    return COMPARE_PRESETS.filter((p) => byDate.has(p.dateA) && byDate.has(p.dateB));
  }, [index.storms]);

  // Each pan on one map moves the other once; the flag stops the echo from the second map's own move event.
  // The side that mounted last takes the other side's camera, so a Retry on one half keeps the pan.
  const wasReady = useRef({ a: false, b: false });
  useEffect(() => {
    const before = wasReady.current;
    wasReady.current = { a: a.ready, b: b.ready };
    const mapA = a.handle.current?.map;
    const mapB = b.handle.current?.map;
    if (!a.ready || !b.ready || !mapA || !mapB) return;
    let syncing = false;
    const follow = (from: typeof mapA, to: typeof mapB) => () => {
      if (syncing) return;
      syncing = true;
      to.jumpTo({ center: from.getCenter(), zoom: from.getZoom(), bearing: from.getBearing(), pitch: from.getPitch() });
      syncing = false;
    };
    const aToB = follow(mapA, mapB);
    const bToA = follow(mapB, mapA);
    mapA.on("move", aToB);
    mapB.on("move", bToA);
    if (before.b && !before.a) bToA();
    else aToB();
    return () => {
      mapA.off("move", aToB);
      mapB.off("move", bToA);
    };
  }, [a.ready, b.ready]);

  const half = (side: typeof a, style: string) =>
    side.error ? (
      <div class="map-overlay compare-error" style={style}>
        <ErrorState error={side.error} onRetry={side.retry} />
      </div>
    ) : side.loading ? (
      <div class="map-overlay compare-error" style={style}>
        <LoadingState file={SWATH_FILE} shape="map" />
      </div>
    ) : null;

  // One part for both sides: two parts with one date would share a name, and a phone has room for one.
  const offSides = [
    { date: dateA, reports: a.reports },
    { date: dateB, reports: b.reports },
  ].filter((side) => side.reports.status === "error");
  const offName = `${[...new Set(offSides.map((side) => side.date))].join(" and ")} reports`;
  const offReports = {
    status: offSides.length > 0 ? "error" : "ready",
    retry: () => offSides.forEach((side) => side.reports.retry()),
  };

  return (
    <>
      {availablePresets.length > 0 ? (
        <div class="compare-presets" role="group" aria-label="Preset storm comparisons">
          <span class="compare-presets-label">Preset pairs</span>
          {availablePresets.map((preset) => {
            const active = dateA === preset.dateA && dateB === preset.dateB;
            return (
              <button
                key={preset.id}
                type="button"
                class="button button-small"
                aria-pressed={active}
                title={preset.title}
                onClick={() => {
                  setDateA(preset.dateA);
                  setDateB(preset.dateB);
                }}
              >
                {preset.label}{" "}
                <span class="mono">
                  {preset.dateA} vs {preset.dateB}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      <div class="try-controls">
        <ScopeSelect storms={index.storms} value={dateA} onChange={setDateA} label="Storm date A" />
        <ScopeSelect storms={index.storms} value={dateB} onChange={setDateB} label="Storm date B" />
        <div class="compare-layer-toggle">
          <button
            type="button"
            class="button button-small"
            aria-pressed={showReports}
            onClick={() => setShowReports((prev) => !prev)}
          >
            SPC: {showReports ? "On" : "Off"}
          </button>
        </div>
      </div>
      <div class="compare-delta-strip" role="region" aria-label="A versus B storm comparison delta">
        <div class="metric-cell">
          <span>Parcels ({"\u2265"} 0.75 in)</span>
          <strong>
            {delta.parcelsA !== null ? formatCount(delta.parcelsA) : "\u2014"} vs{" "}
            {delta.parcelsB !== null ? formatCount(delta.parcelsB) : "\u2014"}
          </strong>
          <span>{`\u0394 ${formatSignedInt(delta.deltaParcels)}`}</span>
        </div>
        <div class="metric-cell">
          <span>Swath area ({"\u2265"} 0.75 in)</span>
          <strong>
            {delta.swathKm2A !== null ? `${delta.swathKm2A.toFixed(1)} km\u00b2` : "\u2014"} vs{" "}
            {delta.swathKm2B !== null ? `${delta.swathKm2B.toFixed(1)} km\u00b2` : "\u2014"}
          </strong>
          <span>{`\u0394 ${formatSignedFloat(delta.deltaSwathKm2, 1, " km\u00b2")}`}</span>
        </div>
        <div class="metric-cell">
          <span>Max radar MESH</span>
          <strong>
            {delta.maxMeshMmA !== null ? `${delta.maxMeshMmA.toFixed(1)} mm` : "\u2014"} vs{" "}
            {delta.maxMeshMmB !== null ? `${delta.maxMeshMmB.toFixed(1)} mm` : "\u2014"}
          </strong>
          <span>{`\u0394 ${formatSignedFloat(delta.deltaMaxMeshMm, 1, " mm")}`}</span>
        </div>
        <div class="metric-cell">
          <span>SPC hail reports in Harris County</span>
          <strong>
            {delta.reportsA ?? "\u2014"} vs {delta.reportsB ?? "\u2014"}
          </strong>
          <span>{`\u0394 ${formatSignedInt(delta.deltaReports)}`}</span>
        </div>
        <div class="metric-cell">
          <span>Peak skill (HSS)</span>
          <strong>
            {formatMetric(delta.hssA)} vs {formatMetric(delta.hssB)}
          </strong>
          <span>{`\u0394 ${formatSignedFloat(delta.deltaHss, 2)}`}</span>
        </div>
      </div>
      {dateA === dateB ? <p class="pane-note">Same storm date on both sides.</p> : null}
      <div class="compare-stage">
        <div class="map-frame compare-frame">
          <div ref={a.container} class="compare-map" role="region" aria-label={`Hail swath for ${dateA}`} tabIndex={-1} />
          <div
            ref={b.container}
            class="compare-map"
            role="region"
            aria-label={`Hail swath for ${dateB}`}
            tabIndex={-1}
            style={`clip-path: inset(0 0 0 ${split}%)`}
          />
          {half(a, `right: ${100 - split}%`)}
          {half(b, `left: ${split}%`)}
          <span class="compare-label compare-label-a mono">{dateA}</span>
          <span class="compare-label compare-label-b mono">{dateB}</span>
          <div class="compare-line" style={`left: ${split}%`} aria-hidden="true" />
        </div>
        <label class="visually-hidden" for={swipeId}>
          Swipe
        </label>
        <input
          id={swipeId}
          class="compare-swipe"
          type="range"
          min={0}
          max={100}
          step={1}
          value={split}
          aria-valuetext={`${split} %`}
          onInput={(event) => setSplit(Number(event.currentTarget.value))}
        />
      </div>
      {a.basemap || b.basemap ? <p class="compare-credit">{BASEMAP_CREDIT}</p> : null}
      <MapNote basemap parts={{ [offName]: offReports, "County lines": metro }} />
      <div class="compare-legend">
        <RulerLegend hidden={hidden} onToggle={toggleClass} />
      </div>
    </>
  );
}

