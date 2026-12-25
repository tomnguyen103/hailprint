import type { FeatureCollection, MultiPolygon } from "geojson";
import { useEffect, useId, useMemo, useState } from "preact/hooks";
import { METRO_BBOX, contains, fetchCounties, harrisFeature } from "../county";
import { DataError, PHENOMENA, type StormsIndex } from "../data/types";
import { BELOW_FIRST_CLASS, OUTSIDE_CROP, formatCount, formatInches } from "../format";
import { ODIN_LABEL, percentText } from "../impact/power";
import { href } from "../router";
import { objectName } from "../ruler";
import { Link } from "../shell/link";
import { RadiusSlider } from "../shell/radius-slider";
import { ReceiptChip } from "../shell/receipt-chip";
import { ErrorState, LoadingState } from "../shell/states";
import { countyAt } from "../state/county";
import { useInternetAll, usePowerAll, useReportsAll, useWarningsAll } from "../state/impact-all";
import { useLoad } from "../state/load";
import { MAX_PIN_RADIUS_KM, METRO_PRESETS, MIN_PIN_RADIUS_KM, setPinCounties, usePin } from "../state/pin";
import { useSwathsAll } from "../state/swaths-all";
import { useTheme } from "../state/theme";
import { REPORT_AREA_NOTE, reportsEdgeKm } from "../storms/map/geo";
import { useMap } from "../storms/map/use-map";
import "../styles/map.css";
import { pointCsvOf, saveCsv } from "./csv";
import {
  type StormPinRow,
  type StormPointDistances,
  summarizeArchiveAtPin,
} from "./point-analysis";
import * as pointAnalysis from "./point-analysis";
import { POINT_HINT, parsePoint } from "./point-form";

const SWATH_FILE = "swath.geojson";
const POINT_ZOOM = 11;
/** The example a first visit shows. It stays local, so it never becomes the pin of the storm map. */
const EXAMPLE = METRO_PRESETS.find((p) => p.id === "cypress")!;

function cropBadgeText(cropStatus: StormPinRow["cropStatus"], radiusKm: number): string {
  if (cropStatus === "outside-crop") {
    return "Outside Harris MESH crop (county outage & warning feeds active)";
  }
  if (cropStatus === "near-edge") {
    return `Near Harris MESH crop edge (\u2264 ${radiusKm + 1} km)`;
  }
  return "Inside Harris MESH crop";
}

function renderSwathCell(row: StormPinRow): string {
  if (row.cropStatus === "outside-crop") {
    return OUTSIDE_CROP;
  }
  if (row.covering !== null) {
    return `${objectName(row.covering.threshold_mm)}, \u2265 ${formatInches(row.covering.threshold_in)} (at pin)`;
  }
  if (row.withinRadius !== null) {
    return `${objectName(row.withinRadius.threshold_mm)}, \u2265 ${formatInches(row.withinRadius.threshold_in)} (${row.withinRadius.distanceKm.toFixed(1)} km)`;
  }
  if (row.nearest !== null) {
    return `${BELOW_FIRST_CLASS} (nearest ${row.nearest.distanceKm.toFixed(1)} km)`;
  }
  return BELOW_FIRST_CLASS;
}

function renderReportsCell(row: StormPinRow): string {
  const { count, maxSizeIn, nearest } = row.reportsWithinRadius;
  if (!row.reportsLoaded) return "no data";
  if (count === 0) {
    return nearest === null ? "0" : `0 (nearest ${nearest.km.toFixed(1)} km)`;
  }
  return `${count} (max ${formatInches(maxSizeIn!)}, ${nearest!.km.toFixed(1)} km)`;
}

function renderWarningsCell(row: StormPinRow): string {
  if (!row.warningsLoaded) return "no data";
  if (row.directWarnings.length === 0) {
    if (row.nearbyWarnings.length > 0) {
      const w = row.nearbyWarnings[0]!;
      return `0 at pin (${w.phenomena} ${w.distanceKm.toFixed(1)} km)`;
    }
    return "none";
  }
  return PHENOMENA.filter((p) => row.warningCounts[p] > 0)
    .map((p) => `${p} \u00d7${row.warningCounts[p]}`)
    .join(" \u00b7 ");
}

function renderPowerCell(row: StormPinRow): string {
  const peak = row.powerPeak;
  if (peak === null || peak.peakOut === null) return "no data";
  if (peak.peakOut === 0) return "0%";
  const sourceNote = peak.source === "odin" ? ` \u00b7 ${ODIN_LABEL}` : "";
  return `${percentText(peak.peakShare)} (${formatCount(peak.peakOut)})${sourceNote}`;
}

function renderInternetCell(row: StormPinRow): string {
  const trough = row.internetTrough;
  if (trough === null || trough.maxDrop === null || trough.minRatio === null) return "no data";
  if (trough.maxDrop === 0) return `0% below baseline (${trough.minRatio.toFixed(3)})`;
  return `${percentText(trough.maxDrop)} below baseline (${trough.minRatio.toFixed(3)})`;
}

/** The dates that a total leaves out, so a missing file never reads as a zero. */
function noDataText(dates: number): string {
  return dates === 0 ? "" : ` (no data for ${dates} ${dates === 1 ? "date" : "dates"})`;
}

function renderCellError(label: string, date: string, err: DataError, onRetry: () => void) {
  return (
    <span>
      {label} off ({err.message}){" "}
      <button type="button" class="button button-small" aria-label={`Retry ${err.file} for ${date}`} onClick={onRetry}>
        Retry
      </button>
    </span>
  );
}

/** Render the interactive coordinate and address hail exposure lookup tool. */
export function PointCheck({ index }: { index: StormsIndex }) {
  const {
    pin,
    radiusKm,
    geoStatus,
    message: geoMessage,
    setPin,
    clearPin,
    setPinRadiusKm,
    setPresetPin,
    locateUser,
  } = usePin();
  const [example, setExample] = useState(pin === null);
  const activePoint = pin?.lngLat ?? (example ? EXAMPLE.lngLat : null);
  const activeLabel = pin !== null ? pin.label : `${EXAMPLE.label}, example`;
  const hasPin = activePoint !== null;

  const swaths = useSwathsAll(index);
  const reportsAll = useReportsAll(index, hasPin);
  const warningsAll = useWarningsAll(index, hasPin);
  const powerAll = usePowerAll(index, hasPin);
  const internetAll = useInternetAll(index, hasPin);
  const metro = useLoad("counties", fetchCounties);
  const { resolved: theme } = useTheme();

  const [latText, setLatText] = useState(() => (activePoint ? activePoint[1].toFixed(4) : ""));
  const [lonText, setLonText] = useState(() => (activePoint ? activePoint[0].toFixed(4) : ""));
  const [invalid, setInvalid] = useState(false);
  const [previewDate, setPreviewDate] = useState<string>(() => index.storms[0]?.storm_date ?? "");
  const [filterMode, setFilterMode] = useState<"all" | "active">("all");

  const { container, handle, ready, error: mapError, retry: retryMap } = useMap(theme, {
    onReady: (next) => {
      next.map.on("click", (event) => {
        const { lng, lat } = event.lngLat;
        if (!contains(METRO_BBOX, [lng, lat])) return;
        setPin([lng, lat], "map");
      });
    },
  });
  const hintId = useId();
  const latId = useId();
  const lonId = useId();

  useEffect(() => {
    if (pin !== null) {
      setExample(false);
      setLatText(pin.lngLat[1].toFixed(4));
      setLonText(pin.lngLat[0].toFixed(4));
      setInvalid(false);
    }
  }, [pin?.lngLat[0], pin?.lngLat[1]]);

  const swathData = swaths.status === "ready" ? swaths.data : null;
  const reportsData = reportsAll.status === "ready" ? reportsAll.data : null;
  const warningsData = warningsAll.status === "ready" ? warningsAll.data : null;
  const powerData = powerAll.status === "ready" ? powerAll.data : null;
  const internetData = internetAll.status === "ready" ? internetAll.data : null;
  const outlines: FeatureCollection<MultiPolygon> | null = metro.status === "ready" ? metro.data : null;
  const countyData = useMemo(() => (outlines !== null ? harrisFeature(outlines) : null), [outlines]);

  const previewIdx = useMemo(() => {
    const idx = index.storms.findIndex((s) => s.storm_date === previewDate);
    return idx >= 0 ? idx : 0;
  }, [index.storms, previewDate]);

  const previewSwath = swathData?.[previewIdx] ?? null;
  const previewReports = reportsData?.[previewIdx] ?? null;

  useEffect(() => {
    if (ready) handle.current?.setData(previewSwath, previewReports, countyData);
  }, [ready, previewSwath, previewReports, countyData]);

  useEffect(() => {
    setPinCounties(outlines);
    if (ready) handle.current?.setCounties(outlines);
  }, [ready, outlines]);

  useEffect(() => {
    if (!ready || !handle.current) return;
    handle.current.setPoint(activePoint);
    if (activePoint) handle.current.flyTo(activePoint, POINT_ZOOM);
  }, [ready, activePoint]);

  const pinnedFips = useMemo(
    () => (activePoint !== null ? countyAt(activePoint, outlines) : null),
    [activePoint, outlines],
  );

  const reportsEdge = useMemo(
    () => (activePoint !== null && countyData !== null ? reportsEdgeKm(activePoint, countyData) : null),
    [activePoint, countyData],
  );

  const pinnedCountyName = useMemo(() => {
    if (pinnedFips === null || outlines === null) return null;
    const feat = outlines.features.find(
      (f) => f.properties?.["fips"] === pinnedFips,
    );
    return feat?.properties?.["name"] ? `${String(feat.properties["name"])} County` : `County ${pinnedFips}`;
  }, [pinnedFips, outlines]);

  const check = (event: Event) => {
    event.preventDefault();
    const next = parsePoint(latText, lonText);
    const valid = next !== null && setPin(next, "manual");
    setInvalid(!valid);

  };

  const onClearPin = () => {
    clearPin();
    setExample(false);
    setLatText("");
    setLonText("");
    setInvalid(false);
  };

  const distances = useMemo((): StormPointDistances[] => {
    if (activePoint === null || swathData === null) return [];
    return index.storms.map((storm, i) =>
      pointAnalysis.computeStormPointDistances({
        storm,
        point: activePoint,
        fips: pinnedFips,
        swath: swathData[i] ?? null,
        reports: reportsData?.[i] ?? null,
        warnings: warningsData?.[i] ?? null,
        power: powerData?.[i] ?? null,
        internet: internetData?.[i] ?? null,
      }),
    );
  }, [activePoint, swathData, index.storms, pinnedFips, reportsData, warningsData, powerData, internetData]);

  const rows = useMemo(
    // without the outline the edge is unknown, so 0 leaves each count of 0 as no data
    (): StormPinRow[] => distances.map((d) => pointAnalysis.applyRadiusToStormDistances(d, radiusKm, reportsEdge ?? 0)),
    [distances, radiusKm, reportsEdge],
  );

  const stormIdxByDate = useMemo(
    () => new Map(index.storms.map((s, i) => [s.storm_date, i])),
    [index.storms],
  );
  const summary = useMemo(() => summarizeArchiveAtPin(rows), [rows]);
  const visibleRows = useMemo(
    () =>
      filterMode === "active"
        ? rows.filter((r) => {
            const idx = stormIdxByDate.get(r.stormDate) ?? -1;
            const hasErr =
              idx >= 0 &&
              Boolean(
                swaths.itemErrors[idx] ||
                  reportsAll.itemErrors[idx] ||
                  warningsAll.itemErrors[idx] ||
                  powerAll.itemErrors[idx] ||
                  internetAll.itemErrors[idx],
              );
            return r.hasActivityNearPin || hasErr;
          })
        : rows,
    [rows, filterMode, stormIdxByDate, swaths.itemErrors, reportsAll.itemErrors, warningsAll.itemErrors, powerAll.itemErrors, internetAll.itemErrors],
  );
  const swathGaps = swaths.itemErrors.filter((e) => e !== null).length;
  const powerGaps = rows.filter((r) => (r.powerPeak?.peakOut ?? null) === null).length;
  const activeCount = useMemo(() => rows.filter((r) => r.hasActivityNearPin).length, [rows]);

  const countyError = metro.status === "error" ? metro : null;
  const impactLoading =
    activePoint !== null &&
    (metro.status === "loading" ||
      reportsAll.status === "loading" ||
      warningsAll.status === "loading" ||
      powerAll.status === "loading" ||
      internetAll.status === "loading");

  let resultsSection = null;
  if (activePoint !== null) {
    if (swaths.status === "error") {
      resultsSection = <ErrorState error={swaths.error} onRetry={swaths.retry} />;
    } else if (swathData === null) {
      resultsSection = swaths.showLoading ? <LoadingState file={SWATH_FILE} shape="table" /> : null;
    } else {
      const firstCropStatus = rows[0]?.cropStatus ?? "inside";
      resultsSection = (
        <section class="point-results" aria-label="Pinned location archive analysis">
          {countyError !== null ? <ErrorState error={countyError.error} onRetry={countyError.retry} /> : null}
          {impactLoading ? (
            <LoadingState file="reports.geojson, warnings.geojson, power.json, internet.json" shape="stats" />
          ) : (
            <>
              <div class="stamp point-stamp">
                <span class="stamp-date mono">
                  {activePoint[1].toFixed(4)}, {activePoint[0].toFixed(4)}
                </span>
                {activeLabel ? <span class="stamp-fact">{activeLabel}</span> : null}
                <span class="stamp-fact">
                  {pinnedCountyName !== null && pinnedFips !== null
                    ? `${pinnedCountyName} (${pinnedFips})`
                    : "8-county Houston Metro"}
                </span>
                <span class="stamp-fact">{cropBadgeText(firstCropStatus, radiusKm)}</span>
                <span class="stamp-fact">
                  Radar-estimated hail size {"\u2264"} <span class="mono">{radiusKm} km</span>:{" "}
                  <span class="mono">
                    {summary.stormsWithSwathWithinRadius}/{summary.totalStorms}
                  </span>
                  {summary.maxSwathWithinRadius
                    ? ` (max ${objectName(summary.maxSwathWithinRadius.threshold_mm)}, \u2265 ${formatInches(summary.maxSwathWithinRadius.threshold_in)})`
                    : ""}
                  {noDataText(swathGaps)}
                </span>
                <span class="stamp-fact">
                  SPC reports {"\u2264"} <span class="mono">{radiusKm} km</span>:{" "}
                  <span class="mono">{summary.totalReportsWithinRadius}</span> across{" "}
                  <span class="mono">{summary.stormsWithReportsWithinRadius}</span> storms
                  {noDataText(summary.stormsWithoutReports)}
                </span>
                {reportsEdge !== null && radiusKm > reportsEdge ? (
                  <span class="stamp-fact">{REPORT_AREA_NOTE}</span>
                ) : null}
                <span class="stamp-fact">
                  Direct NWS warnings: <span class="mono">{summary.totalDirectWarnings}</span> across{" "}
                  <span class="mono">{summary.stormsWithDirectWarnings}</span> storms
                  {noDataText(summary.stormsWithoutWarnings)}
                </span>
                <span class="stamp-fact">
                  Worst county peak:{" "}
                  {summary.worstPowerPeak ? (
                    <>
                      <span class="mono">{percentText(summary.worstPowerPeak.peakShare)}</span> (
                      <span class="mono">{summary.worstPowerPeak.stormDate}</span>)
                    </>
                  ) : powerGaps === rows.length ? (
                    `no data for ${powerGaps} ${powerGaps === 1 ? "date" : "dates"}`
                  ) : (
                    "none"
                  )}
                  {powerGaps < rows.length ? noDataText(powerGaps) : ""}
                  {summary.deepestInternetTrough ? (
                    <>
                      {" \u00b7 "}trough{" "}
                      <span class="mono">{percentText(summary.deepestInternetTrough.maxDrop)}</span> below baseline (
                      <span class="mono">{summary.deepestInternetTrough.stormDate}</span>)
                    </>
                  ) : null}
                </span>
              </div>

              <div class="point-table-toolbar">
                <div class="point-filter-group" role="group" aria-label="Filter archive storm dates">
                  <button
                    type="button"
                    class="button button-small"
                    aria-pressed={filterMode === "all"}
                    onClick={() => setFilterMode("all")}
                  >
                    All <span class="mono">{rows.length}</span> dates
                  </button>
                  <button
                    type="button"
                    class="button button-small"
                    aria-pressed={filterMode === "active"}
                    onClick={() => setFilterMode("active")}
                  >
                    Near pin <span class="mono">{`(${activeCount})`}</span>
                  </button>
                  <button
                    type="button"
                    class="button button-small"
                    onClick={() =>
                      saveCsv(
                        `hailprint-point-${activePoint[1].toFixed(4)}_${activePoint[0].toFixed(4)}-r${radiusKm}km.csv`,
                        pointCsvOf(visibleRows, activePoint, radiusKm),
                      )
                    }
                  >
                    Download CSV ({visibleRows.length})
                  </button>
                </div>
                <span class="point-preview-note">
                  Map preview: <span class="mono">{previewSwath?.receipt.storm_date ?? previewDate}</span>
                </span>
              </div>

              <div class="table-scroll">
                <table class="table point-table">
                  <thead>
                    <tr>
                      <th scope="col">Storm date</th>
                      <th scope="col">
                        Radar-estimated hail size (at pin / {"\u2264"} {radiusKm} km)
                      </th>
                      <th scope="col">SPC reports {"\u2264"} {radiusKm} km</th>
                      <th scope="col">NWS warnings at pin</th>
                      <th scope="col">County power peak</th>
                      <th scope="col">County internet reachability</th>
                      <th scope="col">
                        <span class="visually-hidden">Receipt</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((row) => {
                      const jumpStep = row.firstWarningStep ?? row.powerPeak?.peakStep ?? undefined;
                      const rowIdx = stormIdxByDate.get(row.stormDate) ?? -1;
                      const swathErr = rowIdx >= 0 ? (swaths.itemErrors[rowIdx] ?? null) : null;
                      const reportsErr = rowIdx >= 0 ? (reportsAll.itemErrors[rowIdx] ?? null) : null;
                      const warningsErr = rowIdx >= 0 ? (warningsAll.itemErrors[rowIdx] ?? null) : null;
                      const powerErr = rowIdx >= 0 ? (powerAll.itemErrors[rowIdx] ?? null) : null;
                      const internetErr = rowIdx >= 0 ? (internetAll.itemErrors[rowIdx] ?? null) : null;
                      return (
                        <tr key={row.stormDate} data-active={row.hasActivityNearPin}>
                          <th scope="row" class="point-date-cell">
                            <Link
                              class="mono"
                              href={href({ area: "storms", date: row.stormDate, tab: "map", step: jumpStep })}
                            >
                              {row.stormDate}
                            </Link>
                            <button
                              type="button"
                              class="button button-small"
                              aria-pressed={previewDate === row.stormDate}
                              aria-label={`Preview ${row.stormDate} on the map`}
                              onClick={() => setPreviewDate(row.stormDate)}
                            >
                              Preview
                            </button>
                          </th>
                          <td>
                            {swathErr ? renderCellError("Swath", row.stormDate, swathErr, swaths.retry) : renderSwathCell(row)}
                          </td>
                          <td class="mono">
                            {reportsErr
                              ? renderCellError("Reports", row.stormDate, reportsErr, reportsAll.retry)
                              : renderReportsCell(row)}
                          </td>
                          <td>
                            {warningsErr
                              ? renderCellError("Warnings", row.stormDate, warningsErr, warningsAll.retry)
                              : renderWarningsCell(row)}
                          </td>
                          <td class="mono">
                            {powerErr
                              ? renderCellError("Power", row.stormDate, powerErr, powerAll.retry)
                              : renderPowerCell(row)}
                          </td>
                          <td class="mono">
                            {internetErr
                              ? renderCellError("Internet", row.stormDate, internetErr, internetAll.retry)
                              : renderInternetCell(row)}
                          </td>
                          <td>
                            {row.swathReceipt ? (
                              <ReceiptChip receipt={row.swathReceipt} file={SWATH_FILE} />
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      );
    }
  }

  const countyFailure = activePoint === null && metro.status === "error" ? metro : null;

  return (
    <>
      <form class="point-form" onSubmit={check} noValidate>
        <div class="field">
          <label for={latId}>Latitude</label>
          <input
            id={latId}
            name="latitude"
            class="mono"
            inputMode="decimal"
            autoComplete="off"
            value={latText}
            aria-invalid={invalid}
            aria-describedby={invalid ? hintId : undefined}
            onInput={(event) => setLatText(event.currentTarget.value)}
          />
        </div>
        <div class="field">
          <label for={lonId}>Longitude</label>
          <input
            id={lonId}
            name="longitude"
            class="mono"
            autoComplete="off"
            value={lonText}
            aria-invalid={invalid}
            aria-describedby={invalid ? hintId : undefined}
            onInput={(event) => setLonText(event.currentTarget.value)}
          />
        </div>
        <button type="submit" class="button button-primary">
          Check
        </button>
        <button
          type="button"
          class="button"
          disabled={geoStatus === "locating"}
          aria-busy={geoStatus === "locating"}
          onClick={() => void locateUser()}
        >
          {geoStatus === "locating" ? "Locate\u2026" : "Pin location"}
        </button>
        {hasPin ? (
          <button type="button" class="button" onClick={onClearPin}>
            Clear pin
          </button>
        ) : null}
        <RadiusSlider value={radiusKm} min={MIN_PIN_RADIUS_KM} max={MAX_PIN_RADIUS_KM} onChange={setPinRadiusKm} />
        <div class="point-presets" role="group" aria-label="Houston Metro benchmark presets">
          {METRO_PRESETS.map((preset) => {
            const isSelected =
              activePoint !== null &&
              Math.abs(activePoint[0] - preset.lngLat[0]) < 1e-4 &&
              Math.abs(activePoint[1] - preset.lngLat[1]) < 1e-4;
            return (
              <button
                key={preset.id}
                type="button"
                class="button button-small"
                aria-pressed={isSelected}
                onClick={() => setPresetPin(preset.id)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        {invalid ? (
          <p id={hintId} class="point-hint" role="alert">
            {POINT_HINT}
          </p>
        ) : null}
        {geoStatus === "error" && geoMessage !== null ? (
          <p class="point-hint" role="alert">
            {geoMessage}
          </p>
        ) : null}
      </form>
      <div class="map-stage point-map">
        <div
          ref={container}
          class="map-frame"
          role="region"
          aria-label="Map of the previewed hail swath, click inside the 8-county Houston Metro to pin a location"
          tabIndex={-1}
        />
        {mapError ? (
          <div class="map-overlay">
            <ErrorState error={mapError} onRetry={retryMap} />
          </div>
        ) : null}
      </div>
      {countyFailure ? <ErrorState error={countyFailure.error} onRetry={countyFailure.retry} /> : null}
      {resultsSection}
    </>
  );
}
