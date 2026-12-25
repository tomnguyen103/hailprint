import type { FeatureCollection, MultiPolygon } from "geojson";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { fetchCounties, harrisFeature } from "../county";
import { DATA_BASE, fetchJson } from "../data/fetch";
import { guardSwath, guardWarnings } from "../data/guard";
import { type InternetFile, type PowerFile, type ReportsFile, type Storm, type SwathFile, type WarningsFile } from "../data/types";
import type { Fill } from "../impact/power";
import { fillNotes, InternetLegend, PowerFillControl, PowerLegend } from "../impact/power-fill";
import { Timeline } from "../impact/timeline";
import { ErrorState, LoadingState } from "../shell/states";
import { countyAt } from "../state/county";
import { type Load, SHOW_AFTER_MS, useLoad } from "../state/load";
import { PHONE } from "../state/media";
import { type CarriedPick, getPinState, setPinCounties, takePick, usePin } from "../state/pin";
import { useTheme } from "../state/theme";
import "../styles/map.css";
import { TimeSlider, eventJumpChips } from "../time/slider";
import { LAYER_ROWS, LayersControl, type LayerState } from "./layers-control";
import type { MapHandle } from "./map/create-map";
import { boundsOf, buildPick, refreshPick } from "./map/geo";
import { Inspector, type Pick } from "./map/inspector";
import { type LayerName, warningsNote } from "./map/layers";
import { MapNote } from "./map/map-note";
import { RulerLegend } from "./map/ruler-legend";
import { useMap } from "./map/use-map";
import { RULER } from "../ruler";
import { defaultFill } from "./select";

const SWATH_FILE = "swath.geojson";
const PIN_ZOOM = 11;

interface Props {
  storm: Storm;
  runTime?: string;
  reports: Load<ReportsFile> & { retry: () => void };
  /** The power file load; the workspace owns it because its Harris peak sets the default step. */
  power: Load<PowerFile | null>;
  /** The internet file load; the workspace owns it so the data pane reads the same file. */
  internet: Load<InternetFile | null>;
  step: number;
  onStep: (step: number) => void;
  /** The picked county for the power strip; the workspace owns it so a pick never moves the step. */
  fips: string;
  onCounty: (fips: string) => void;
}

export type DatedPick = Pick & { date: string };

/** True only when the pick belongs to the current storm date. */
export function isPickForStorm(pick: DatedPick | null, stormDate: string): pick is DatedPick {
  return pick !== null && pick.date === stormDate;
}

/** The pin whose sheet has opened. It outlives the pane, because another tab unmounts the pane. */
let openedPin = "";

export function MapPane({ storm, runTime, reports, power, internet, step, onStep, fips, onCounty }: Props) {
  const keyOf = (file: string) => (runTime ? `${runTime}:${file}` : file);
  const swath = useLoad(keyOf(storm.files.swath), (signal) =>
    fetchJson(storm.files.swath, guardSwath, DATA_BASE, signal),
  );
  const metro = useLoad("counties", fetchCounties);
  const warningsFile = storm.files.warnings;
  const warnings = useLoad<WarningsFile | null>(warningsFile === null ? "warnings:none" : keyOf(warningsFile), (signal) =>
    warningsFile === null ? Promise.resolve(null) : fetchJson(warningsFile, guardWarnings, DATA_BASE, signal),
  );
  const { resolved: theme } = useTheme();
  const { pin, geoStatus, message: geoMessage, clearPin, locateUser } = usePin();
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const [layers, setLayers] = useState<LayerState>({ swath: true, reports: true, warnings: true });
  const [fill, setFill] = useState<Fill>(() => defaultFill(storm.files));
  const [pick, setPick] = useState<DatedPick | null>(null);
  const activePick = isPickForStorm(pick, storm.storm_date) ? pick : null;

  useEffect(() => {
    setFill(defaultFill(storm.files));
  }, [storm.storm_date, storm.files.power, storm.files.internet]);
  // the point of "Inspect on map", read once
  const carried = useRef<CarriedPick | null>();
  if (carried.current === undefined) carried.current = takePick();
  // the map can be not ready yet, so another storm date drops the point here
  if (carried.current && carried.current.date !== storm.storm_date) carried.current = null;
  const stormDateRef = useRef(storm.storm_date);
  stormDateRef.current = storm.storm_date;
  // a new publish reloads the swath of the same date; the old one stays until the new one is ready
  const lastSwath = useRef<{ date: string; data: SwathFile } | null>(null);
  if (swath.status === "ready") lastSwath.current = { date: storm.storm_date, data: swath.data };
  const held = swath.status === "loading" && lastSwath.current?.date === storm.storm_date ? lastSwath.current.data : null;
  const swathData = swath.status === "ready" ? swath.data : held;
  const swathRef = useRef<SwathFile | null>(null);
  swathRef.current = swathData;
  const reportsRef = useRef<ReportsFile | null>(null);
  reportsRef.current = reports.status === "ready" ? reports.data : null;
  const outlinesRef = useRef<FeatureCollection<MultiPolygon> | null>(null);
  const onCountyRef = useRef(onCounty);
  onCountyRef.current = onCounty;

  const pickCoordinate = useCallback((lngLat: [number, number]) => {
    const next = buildPick(
      stormDateRef.current,
      lngLat,
      swathRef.current,
      reportsRef.current,
      outlinesRef.current,
    );
    if (next.countyFips !== undefined && next.countyFips !== null) {
      onCountyRef.current(next.countyFips);
    }
    setPick(next);
  }, []);

  const onMapReady = useCallback(
    (next: MapHandle) => {
      next.map.on("click", (event) => {
        const lngLat: [number, number] = [event.lngLat.lng, event.lngLat.lat];
        pickCoordinate(lngLat);
      });
    },
    [pickCoordinate],
  );
  const { container, handle, ready, basemap, error: mapError, retry: retryMap } = useMap(theme, {
    onReady: onMapReady,
  });

  // Data: the latest swath, reports, and county go to the sources; the camera fits the swath.
  const reportsData = reports.status === "ready" ? reports.data : null;
  const warningsData = warnings.status === "ready" ? warnings.data : null;
  const powerData = power.status === "ready" ? power.data : null;
  const internetData = internet.status === "ready" ? internet.data : null;
  const outlines: FeatureCollection<MultiPolygon> | null = metro.status === "ready" ? metro.data : null;
  const countyData = useMemo(() => (outlines !== null ? harrisFeature(outlines) : null), [outlines]);
  outlinesRef.current = outlines;
  useEffect(() => {
    if (!ready || !handle.current) return;
    handle.current.setData(swathData, reportsData, countyData);
  }, [ready, swathData, reportsData, countyData]);
  useEffect(() => {
    setPinCounties(outlines);
    if (ready) handle.current?.setCounties(outlines);
  }, [ready, outlines]);
  useEffect(() => {
    if (ready) handle.current?.setFill(fill, fill === "internet" ? internetData : powerData, step);
  }, [ready, fill, powerData, internetData, step]);
  const camera = useRef<{ map: MapHandle; date: string; pin: string } | null>(null);
  useEffect(() => {
    if (!ready || !handle.current || !swathData) return;
    // a new publish reloads the swath of the same date; the camera and the pick of the reader stay
    const pinKey = pin?.lngLat.join() ?? "";
    const last = camera.current;
    const sameView = last !== null && last.map === handle.current && last.date === storm.storm_date;
    if (sameView && last.pin === pinKey) return;
    camera.current = { map: handle.current, date: storm.storm_date, pin: pinKey };
    const opened = openedPin === pinKey;
    openedPin = pinKey;
    if (carried.current) {
      handle.current.flyTo(carried.current.lngLat, PIN_ZOOM);
      pickCoordinate(carried.current.lngLat);
      carried.current = null;
    } else if (pin !== null) {
      handle.current.setPoint(pin.lngLat);
      handle.current.flyTo(pin.lngLat, PIN_ZOOM);
      // the sheet covers the map, so it opens once for a pin and not again on each date
      if (!opened || !window.matchMedia(PHONE).matches) pickCoordinate(pin.lngLat);
    } else if (!sameView) {
      // a cleared pin leaves the reader on the point that they inspect
      handle.current.fit(boundsOf(swathData));
      setPick(null);
    }
  }, [ready, swathData, storm.storm_date, pin?.lngLat[0], pin?.lngLat[1], pickCoordinate]);

  useEffect(() => {
    setPick((prev) => {
      const next = refreshPick(prev, storm.storm_date, swathData, reportsData, outlines);
      if (
        prev !== null &&
        prev.date === storm.storm_date &&
        prev.countyFips === undefined &&
        next?.countyFips !== undefined &&
        next.countyFips !== null
      ) {
        onCountyRef.current(next.countyFips);
      }
      return next;
    });
  }, [swathData, reportsData, outlines, storm.storm_date]);

  const displayPoint = activePick?.lngLat ?? pin?.lngLat ?? null;
  useEffect(() => {
    if (!ready || !handle.current) return;
    handle.current.setPoint(displayPoint);
  }, [ready, displayPoint]);
  useEffect(() => {
    if (!ready || !handle.current) return;
    for (const m of RULER) handle.current.setClassVisible(m.threshold_mm, !hidden.has(m.threshold_mm));
  }, [ready, hidden]);
  useEffect(() => {
    if (!ready || !handle.current) return;
    for (const row of LAYER_ROWS) handle.current.setLayerVisible(row.name, layers[row.name]);
  }, [ready, layers]);
  useEffect(() => {
    if (ready) handle.current?.setWarnings(warningsData, storm.storm_date, step);
  }, [ready, warningsData, storm.storm_date, step]);
  useEffect(() => {
    if (ready) handle.current?.setReportCutoff(step);
  }, [ready, step]);

  const [mapSlow, setMapSlow] = useState(false);
  useEffect(() => {
    if (ready || mapError) return;
    const timer = setTimeout(() => setMapSlow(true), SHOW_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setMapSlow(false);
    };
  }, [ready, mapError]);

  const toggle = useCallback(
    (thresholdMm: number) => {
      const next = new Set(hidden);
      const wasHidden = next.has(thresholdMm);
      if (wasHidden) next.delete(thresholdMm);
      else next.add(thresholdMm);
      setHidden(next);
    },
    [hidden],
  );
  const toggleLayer = useCallback((name: LayerName, on: boolean) => setLayers((prev) => ({ ...prev, [name]: on })), []);
  const close = useCallback(() => {
    setPick(null);
    container.current?.focus();
  }, []);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const pinButton = useRef<HTMLButtonElement>(null);
  const onPinMyLocation = useCallback(() => {
    // `aria-disabled` keeps the focus on the button, so the click still arrives
    if (getPinState().geoStatus === "locating") return;
    void locateUser().then((next) => {
      if (mounted.current && next.geoStatus === "ready" && next.pin !== null) {
        handle.current?.setPoint(next.pin.lngLat);
        handle.current?.flyTo(next.pin.lngLat, PIN_ZOOM);
        // the map can be not ready, so the camera effect does not record this sheet
        openedPin = next.pin.lngLat.join();
        pickCoordinate(next.pin.lngLat);
      }
    });
  }, [locateUser, pickCoordinate]);

  const receipt = swathData?.receipt ?? null;
  const warningsLine = warningsNote(warningsFile, warnings);
  // A failed power file or county file hides the fill with one line; the hail map stays.
  const powerAvailable = powerData !== null && outlines !== null;
  const internetAvailable = internetData !== null && outlines !== null;
  const { power: powerLine, internet: internetLine } = fillNotes(
    storm.files,
    power,
    internet,
    metro,
    storm.storm_date,
  );
  const jumps = useMemo(
    () =>
      eventJumpChips({
        date: storm.storm_date,
        warnings: warningsData,
        reports: reportsData,
        power: powerData,
        internet: internetData,
        fips,
      }),
    [storm.storm_date, warningsData, reportsData, powerData, internetData, fips],
  );
  const resolvedPick = useMemo(
    () =>
      activePick === null
        ? null
        : outlines !== null
          ? activePick.countyFips !== undefined
            ? activePick
            : { ...activePick, countyFips: countyAt(activePick.lngLat, outlines) }
          : { ...activePick, countyFips: null },
    [activePick, outlines],
  );
  return (
    <div class="map-pane" data-inspector={resolvedPick !== null && receipt !== null}>
      <div class="map-main">
        <div class="map-stage">
          <div ref={container} class="map-frame" role="region" aria-label="Map of the hail swath" tabIndex={-1} />
          {mapError ? (
            <div class="map-overlay">
              <ErrorState error={mapError} onRetry={retryMap} />
            </div>
          ) : swath.status === "error" ? (
            <div class="map-overlay">
              <ErrorState error={swath.error} onRetry={swath.retry} />
            </div>
          ) : null}
          {!mapError && swath.status !== "error" && ((swathData === null && swath.showLoading) || (mapSlow && !ready)) ? (
            <div class="map-overlay">
              <LoadingState file={swath.status === "ready" ? "map" : SWATH_FILE} shape="map" />
            </div>
          ) : null}
          <div class="map-controls">
            <div class="map-pin-controls" role="group" aria-label="Location pin">
              <button
                ref={pinButton}
                type="button"
                class="button button-small"
                aria-disabled={geoStatus === "locating"}
                aria-busy={geoStatus === "locating"}
                onClick={onPinMyLocation}
              >
                {geoStatus === "locating" ? "Locate\u2026" : "Pin location"}
              </button>
              {pin !== null ? (
                <button
                  type="button"
                  class="button button-small"
                  onClick={() => {
                    clearPin();
                    setPick(null);
                    pinButton.current?.focus();
                  }}
                >
                  Clear pin
                </button>
              ) : null}
              <button
                type="button"
                class="button button-small"
                aria-label="Inspect map centre"
                title="Inspect map centre"
                disabled={!ready}
                onClick={() => {
                  const centre = handle.current?.map.getCenter();
                  if (centre) pickCoordinate([centre.lng, centre.lat]);
                }}
              >
                Inspect
              </button>
              {geoStatus === "error" && geoMessage !== null ? (
                <p class="layers-note" role="alert">
                  {geoMessage}
                </p>
              ) : null}
            </div>
            <MapNote basemap={!ready || basemap} parts={{ Reports: reports, "County lines": metro }} />
            <LayersControl layers={layers} warnings={{ available: warningsData !== null, note: warningsLine }} onToggle={toggleLayer} />
            <PowerFillControl
              fill={fill}
              power={{ available: powerAvailable, note: powerLine }}
              internet={{ available: internetAvailable, note: internetLine }}
              onFill={setFill}
            />
          </div>
          <div class="map-legends">
            <PowerLegend fill={powerAvailable ? fill : "none"} source={powerData?.source ?? "eaglei"} />
            <InternetLegend fill={internetAvailable ? fill : "none"} />
            <RulerLegend hidden={hidden} onToggle={toggle} />
          </div>
        </div>
        <TimeSlider
          date={storm.storm_date}
          step={step}
          jumps={jumps}
          onStep={onStep}
        />
        <Timeline
          date={storm.storm_date}
          step={step}
          warnings={warningsData}
          note={warningsLine}
          reports={reportsData}
          reportsFailed={reports.status === "error"}
          power={powerData}
          internet={internetData}
          internetNote={internetLine}
          fips={fips}
          onStep={onStep}
        />
      </div>
      {resolvedPick !== null && receipt !== null ? (
        <Inspector
          pick={resolvedPick}
          receipt={receipt}
          swath={swathData}
          reports={reportsData}
          warnings={warningsData}
          harris={countyData}
          power={powerData}
          internet={internetData}
          step={step}
          onStep={onStep}
          fips={fips}
          onCounty={onCounty}
          onClose={close}
        />
      ) : null}
    </div>
  );
}
