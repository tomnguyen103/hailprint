// Runtime guards for the published files. Each guard throws DataError with the file name
// and the first missing or mistyped key, so the error state can name the problem.
// Each guard checks every key the site reads from that file, and nothing more.
import type { FeatureCollection, MultiPolygon } from "geojson";
import { METRO_FIPS, STEP_MINUTES, STEPS, isValidCalendarDate, SIZE_CLASSES_MM } from "./constants";
import type {
  InternetFile,
  LiveFile,
  Pairs,
  PipelineFile,
  PowerFile,
  ReportsFile,
  StormsIndex,
  SwathFile,
  WarningsFile,
  ZipCounts,
} from "./types";
import { DataError, PHENOMENA } from "./types";

type Rec = Record<string, unknown>;

/** The run log cap; `publish.MAX_RUNS` writes the same number. */
export const MAX_RUNS = 50;

/** The published file paths inside `site/data/`, as `storms.json` lists them; the schema `$defs` hold the same two patterns. */
export const GEOJSON_PATH = /^storms\/\d{4}-\d{2}-\d{2}\/[a-z-]+\.geojson$/;
export const JSON_PATH = /^storms\/\d{4}-\d{2}-\d{2}\/[a-z-]+\.json$/;
/** The index keys for the impact files, each a path or null. */
const IMPACT_FILES: [string, RegExp][] = [
  ["power", JSON_PATH],
  ["internet", JSON_PATH],
  ["warnings", GEOJSON_PATH],
];

/** A run time as `publish` writes it: UTC to the second, no fraction. */
const RUN_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function rec(file: string, value: unknown, path: string): Rec {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DataError(file, `${path} is not an object`);
  }
  return value as Rec;
}

function list(file: string, value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new DataError(file, `${path} is not an array`);
  return value;
}

function str(file: string, value: unknown, path: string): string {
  if (typeof value !== "string") throw new DataError(file, `${path} is not a string`);
  return value;
}

function num(file: string, value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new DataError(file, `${path} is not a number`);
  return value;
}

function numOrNull(file: string, value: unknown, path: string): void {
  if (value !== null) num(file, value, path);
}

function nonNegNum(file: string, value: unknown, path: string): number {
  const n = num(file, value, path);
  if (n < 0) throw new DataError(file, `${path} is below 0`);
  return n;
}

function posNum(file: string, value: unknown, path: string): number {
  const n = num(file, value, path);
  if (n <= 0) throw new DataError(file, `${path} is not above 0`);
  return n;
}

function runTime(file: string, value: unknown, path: string): void {
  const text = str(file, value, path);
  if (!RUN_TIME.test(text) || !isValidCalendarDate(text.slice(0, 10))) {
    throw new DataError(file, `${path} is not a run time`);
  }
  const hour = Number(text.slice(11, 13));
  const minute = Number(text.slice(14, 16));
  const second = Number(text.slice(17, 19));
  if (hour > 23 || minute > 59 || second > 59) {
    throw new DataError(file, `${path} is not a run time`);
  }
}

const COMMIT = /^[0-9a-f]{7,40}(-dirty)?$/;

function commit(file: string, value: unknown, path: string): void {
  if (value !== undefined && !COMMIT.test(str(file, value, path))) throw new DataError(file, `${path} is not a commit`);
}

/** A whole number of files or days, never negative. */
function count(file: string, value: unknown, path: string): number {
  const n = num(file, value, path);
  if (!Number.isInteger(n) || n < 0) throw new DataError(file, `${path} is not a count`);
  return n;
}

function filePath(file: string, value: unknown, path: string, pattern: RegExp, stormDate?: string): void {
  const text = str(file, value, path);
  if (!pattern.test(text)) throw new DataError(file, `${path} is not a published file path`);
  if (stormDate !== undefined && !text.startsWith(`storms/${stormDate}/`)) {
    throw new DataError(file, `${path} does not match storm_date ${stormDate}`);
  }
}

/** The receipt every published file carries; the receipt list renders each key. */
function guardReceipt(file: string, value: unknown, path = "receipt"): void {
  const receipt = rec(file, value, path);
  date(file, receipt["storm_date"], `${path}.storm_date`);
  list(file, receipt["sources"], `${path}.sources`).forEach((item, i) => {
    const source = rec(file, item, `${path}.sources[${i}]`);
    for (const key of ["source", "product", "file"]) str(file, source[key], `${path}.sources[${i}].${key}`);
  });
  str(file, receipt["confidence"], `${path}.confidence`);
  runTime(file, receipt["run_time"], `${path}.run_time`);
  str(file, receipt["package_version"], `${path}.package_version`);
}

export function guardIndex(value: unknown): StormsIndex {
  const file = "storms.json";
  const root = rec(file, value, "index");
  str(file, root["confidence"], "confidence");
  runTime(file, root["run_time"], "run_time");
  str(file, root["package_version"], "package_version");
  const radiusDefault = count(file, root["radius_km_default"], "radius_km_default");
  if (root["radius_km_max"] !== undefined) {
    const radiusMax = count(file, root["radius_km_max"], "radius_km_max");
    if (radiusDefault > radiusMax) {
      throw new DataError(file, `radius_km_default (${radiusDefault}) exceeds radius_km_max (${radiusMax})`);
    }
  }
  const seenDates = new Set<string>();
  let prevDate: string | null = null;
  list(file, root["storms"], "storms").forEach((item, i) => {
    const at = `storms[${i}]`;
    const storm = rec(file, item, at);
    const stormDate = str(file, storm["storm_date"], `${at}.storm_date`);
    if (!isValidCalendarDate(stormDate)) {
      throw new DataError(file, `${at}.storm_date is not a date`);
    }
    if (seenDates.has(stormDate)) {
      throw new DataError(file, `${at}.storm_date duplicates ${stormDate}`);
    }
    if (prevDate !== null && stormDate > prevDate) {
      throw new DataError(file, `${at}.storm_date is out of order (${stormDate} after ${prevDate})`);
    }
    seenDates.add(stormDate);
    prevDate = stormDate;
    for (const key of ["scored_reports", "excluded_reports"]) count(file, storm[key], `${at}.${key}`);
    numOrNull(file, storm["report_count"], `${at}.report_count`);
    if (
      typeof storm["report_count"] === "number" &&
      (!Number.isInteger(storm["report_count"]) || storm["report_count"] < 0)
    ) {
      throw new DataError(file, `${at}.report_count is not a count`);
    }
    for (const key of ["max_size_in", "max_mesh_mm"]) numOrNull(file, storm[key], `${at}.${key}`);
    if (storm["report_source"] !== null) {
      const source = str(file, storm["report_source"], `${at}.report_source`);
      if (source !== "wcm" && source !== "spc-daily") {
        throw new DataError(file, `${at}.report_source is not wcm or spc-daily`);
      }
    }
    // A missing key is undefined, and outValue throws on it, as the schema requires the key.
    outValue(file, storm["parcel_total"], `${at}.parcel_total`);
    const table = list(file, storm["table"], `${at}.table`);
    if (table.length !== SIZE_CLASSES_MM.length) {
      throw new DataError(file, `${at}.table has ${table.length} rows, not ${SIZE_CLASSES_MM.length}`);
    }
    table.forEach((rowItem, r) => {
      const rowAt = `${at}.table[${r}]`;
      const row = rec(file, rowItem, rowAt);
      if (row["threshold_mm"] !== SIZE_CLASSES_MM[r]) {
        throw new DataError(file, `${rowAt}.threshold_mm is not ${SIZE_CLASSES_MM[r]}`);
      }
      posNum(file, row["threshold_in"], `${rowAt}.threshold_in`);
      nonEmptyStr(file, row["label"], `${rowAt}.label`);
      for (const key of ["hits", "misses", "false_alarms", "correct_negatives"]) {
        count(file, row[key], `${rowAt}.${key}`);
      }
      nonNegNum(file, row["swath_km2"], `${rowAt}.swath_km2`);
      for (const key of ["pod", "far", "csi", "hss"]) numOrNull(file, row[key], `${rowAt}.${key}`);
      nonNegNum(file, row["unverifiable_km2"], `${rowAt}.unverifiable_km2`);
    });
    const files = rec(file, storm["files"], `${at}.files`);
    for (const key of ["swath", "reports"]) filePath(file, files[key], `${at}.files.${key}`, GEOJSON_PATH, stormDate);
    filePath(file, files["pairs"], `${at}.files.pairs`, JSON_PATH, stormDate);
    // The impact keys have no default: a missing key is undefined, and filePath throws on it.
    for (const [key, pattern] of IMPACT_FILES) {
      if (files[key] !== null) filePath(file, files[key], `${at}.files.${key}`, pattern, stormDate);
    }
    if (files["zip_counts"] !== null) filePath(file, files["zip_counts"], `${at}.files.zip_counts`, JSON_PATH, stormDate);
  });
  return value as StormsIndex;
}

function date(file: string, value: unknown, path: string): void {
  if (!isValidCalendarDate(str(file, value, path))) throw new DataError(file, `${path} is not a date`);
}

function dates(file: string, value: unknown, path: string): void {
  list(file, value, path).forEach((v, j) => date(file, v, `${path}[${j}]`));
}

const SKIPPED_LAYER_KEYS = ["warnings", "power", "internet"];

export function guardPipeline(value: unknown): PipelineFile {
  const file = "pipeline.json";
  const root = rec(file, value, "pipeline");
  for (const key of ["confidence", "package_version"]) str(file, root[key], key);
  runTime(file, root["run_time"], "run_time");
  const runs = list(file, root["runs"], "runs");
  if (runs.length > MAX_RUNS) throw new DataError(file, `runs has ${runs.length} entries, more than ${MAX_RUNS}`);
  runs.forEach((item, i) => {
    const at = `runs[${i}]`;
    const run = rec(file, item, at);
    str(file, run["package_version"], `${at}.package_version`);
    runTime(file, run["run_time"], `${at}.run_time`);
    dates(file, run["storm_dates"], `${at}.storm_dates`);
    count(file, run["file_count"], `${at}.file_count`);
    commit(file, run["commit"], `${at}.commit`);
    if (run["skipped_layers"] !== undefined) {
      const skipped = rec(file, run["skipped_layers"], `${at}.skipped_layers`);
      for (const key of Object.keys(skipped)) {
        if (!SKIPPED_LAYER_KEYS.includes(key)) {
          throw new DataError(file, `${at}.skipped_layers.${key} is not an allowed key`);
        }
      }
      for (const key of SKIPPED_LAYER_KEYS) {
        count(file, skipped[key], `${at}.skipped_layers.${key}`);
      }
    }
  });
  if (!("archive" in root)) throw new DataError(file, "archive is missing");
  if (root["archive"] !== null) {
    const archive = rec(file, root["archive"], "archive");
    for (const key of ["days", "days_without_12z"]) count(file, archive[key], `archive.${key}`);
    for (const key of ["first_storm_date", "last_storm_date"]) date(file, archive[key], `archive.${key}`);
    list(file, archive["years"], "archive.years").forEach((item, i) => {
      const at = `archive.years[${i}]`;
      const year = rec(file, item, at);
      num(file, year["year"], `${at}.year`);
      for (const key of ["days", "days_with_12z"]) count(file, year[key], `${at}.${key}`);
    });
  }
  list(file, root["sources"], "sources").forEach((item, i) => {
    const at = `sources[${i}]`;
    const source = rec(file, item, at);
    for (const key of ["source", "product"]) str(file, source[key], `${at}.${key}`);
    dates(file, source["storm_dates"], `${at}.storm_dates`);
  });
  return value as PipelineFile;
}

export function guardPairs(value: unknown): Pairs {
  const file = "pairs.json";
  const root = rec(file, value, "pairs");
  guardReceipt(file, root["receipt"]);
  const radiusDefault = count(file, root["radius_km_default"], "radius_km_default");
  const radiusMax = count(file, root["radius_km_max"], "radius_km_max");
  if (radiusDefault > radiusMax) {
    throw new DataError(file, `radius_km_default (${radiusDefault}) exceeds radius_km_max (${radiusMax})`);
  }
  nonNegNum(file, root["edge_margin_m"], "edge_margin_m");
  const classes = list(file, root["classes"], "classes");
  if (classes.length === 0) throw new DataError(file, "classes is empty");
  classes.forEach((item, i) => {
    const at = `classes[${i}]`;
    const cls = rec(file, item, at);
    for (const key of ["threshold_mm", "threshold_in"]) num(file, cls[key], `${at}.${key}`);
    nonNegNum(file, cls["swath_km2"], `${at}.swath_km2`);
    str(file, cls["label"], `${at}.label`);
    const unverifiable = list(file, cls["unverifiable_km2"], `${at}.unverifiable_km2`);
    if (unverifiable.length !== radiusMax + 1) {
      throw new DataError(
        file,
        `${at}.unverifiable_km2 has ${unverifiable.length} entries, expected ${radiusMax + 1}`,
      );
    }
    unverifiable.forEach((v, j) => nonNegNum(file, v, `${at}.unverifiable_km2[${j}]`));
  });
  list(file, root["reports"], "reports").forEach((item, i) => {
    const at = `reports[${i}]`;
    const report = rec(file, item, at);
    for (const key of ["id", "size_in", "edge_m"]) num(file, report[key], `${at}.${key}`);
    const dist = list(file, report["dist_m"], `${at}.dist_m`);
    if (dist.length !== classes.length) {
      throw new DataError(file, `${at}.dist_m has ${dist.length} entries for ${classes.length} classes`);
    }
    dist.forEach((v, j) => {
      if (v !== null) nonNegNum(file, v, `${at}.dist_m[${j}]`);
    });
  });
  return value as Pairs;
}

export function guardZipCounts(value: unknown): ZipCounts {
  const file = "zip-counts.json";
  const root = rec(file, value, "zip counts");
  guardReceipt(file, root["receipt"]);
  list(file, root["classes"], "classes").forEach((item, i) => {
    const at = `classes[${i}]`;
    const cls = rec(file, item, at);
    for (const key of ["threshold_mm", "threshold_in", "parcel_count"]) num(file, cls[key], `${at}.${key}`);
    str(file, cls["label"], `${at}.label`);
  });
  list(file, root["zips"], "zips").forEach((item, i) => {
    const at = `zips[${i}]`;
    const row = rec(file, item, at);
    str(file, row["zip"], `${at}.zip`);
    for (const key of ["threshold_mm", "parcel_count"]) num(file, row[key], `${at}.${key}`);
  });
  return value as ZipCounts;
}

/** A FeatureCollection whose features each carry `properties` and `geometry.coordinates`. */
function guardCollection(file: string, value: unknown): Rec[] {
  const root = rec(file, value, "collection");
  if (root["type"] !== "FeatureCollection") throw new DataError(file, "type is not FeatureCollection");
  return list(file, root["features"], "features").map((item, i) => {
    const at = `features[${i}]`;
    const feature = rec(file, item, at);
    if (feature["type"] !== "Feature") throw new DataError(file, `${at}.type is not Feature`);
    const geometry = rec(file, feature["geometry"], `${at}.geometry`);
    list(file, geometry["coordinates"], `${at}.geometry.coordinates`);
    return rec(file, feature["properties"], `${at}.properties`);
  });
}

export function guardReports(value: unknown): ReportsFile {
  const file = "reports.geojson";
  const root = rec(file, value, "collection");
  guardReceipt(file, root["receipt"]);
  const propsList = guardCollection(file, value);
  const features = list(file, root["features"], "features");
  propsList.forEach((props, i) => {
    const at = `features[${i}]`;
    for (const key of ["time", "location", "county", "state"]) str(file, props[key], `${at}.properties.${key}`);
    for (const key of ["id", "size_in"]) num(file, props[key], `${at}.properties.${key}`);
    const geom = rec(file, rec(file, features[i], at)["geometry"], `${at}.geometry`);
    if (geom["type"] !== "Point") {
      throw new DataError(file, `${at}.geometry.type is not Point`);
    }
    const coords = geom["coordinates"];
    if (!isPosition(coords)) {
      throw new DataError(file, `${at}.geometry.coordinates is not a finite [lon, lat] position`);
    }
  });
  return value as ReportsFile;
}

export function guardSwath(value: unknown): SwathFile {
  const file = "swath.geojson";
  guardReceipt(file, rec(file, value, "collection")["receipt"]);
  guardCollection(file, value).forEach((props, i) => {
    num(file, props["threshold_mm"], `features[${i}].properties.threshold_mm`);
    num(file, props["threshold_in"], `features[${i}].properties.threshold_in`);
    str(file, props["label"], `features[${i}].properties.label`);
    num(file, props["area_km2"], `features[${i}].properties.area_km2`);
  });
  guardMultiPolygons(file, value);
  return value as SwathFile;
}

function isPosition(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === "number" && Number.isFinite(n));
}

/** Every feature geometry is a MultiPolygon whose rings each hold 4 or more finite [x, y] positions. */
function guardMultiPolygons(file: string, value: unknown): void {
  list(file, rec(file, value, "collection")["features"], "features").forEach((item, i) => {
    const at = `features[${i}].geometry`;
    const geometry = rec(file, rec(file, item, `features[${i}]`)["geometry"], at);
    if (geometry["type"] !== "MultiPolygon") throw new DataError(file, `${at}.type is not MultiPolygon`);
    list(file, geometry["coordinates"], `${at}.coordinates`).forEach((polygon, p) => {
      list(file, polygon, `${at}.coordinates[${p}]`).forEach((ring, r) => {
        const path = `${at}.coordinates[${p}][${r}]`;
        const positions = list(file, ring, path);
        if (positions.length < 4 || !positions.every(isPosition)) {
          throw new DataError(file, `${path} is not a ring of 4 or more finite [x, y] positions`);
        }
      });
    });
  });
}

/** The property keys a warning feature may carry, the same seven as the warnings schema. */
const WARNING_KEYS = [
  "phenomena",
  "significance",
  "event_label",
  "eventid",
  "polygon_begin",
  "polygon_end",
  "product_id",
];

export function guardWarnings(value: unknown): WarningsFile {
  const file = "warnings.geojson";
  guardReceipt(file, rec(file, value, "collection")["receipt"]);
  guardCollection(file, value).forEach((props, i) => {
    const at = `features[${i}].properties`;
    for (const key of Object.keys(props)) {
      if (!WARNING_KEYS.includes(key)) throw new DataError(file, `${at}.${key} is not an allowed property`);
    }
    if (!(PHENOMENA as readonly string[]).includes(str(file, props["phenomena"], `${at}.phenomena`))) {
      throw new DataError(file, `${at}.phenomena is not SV, TO, or FF`);
    }
    if (props["significance"] !== "W") throw new DataError(file, `${at}.significance is not W`);
    for (const key of ["event_label", "product_id"]) str(file, props[key], `${at}.${key}`);
    count(file, props["eventid"], `${at}.eventid`);
    for (const key of ["polygon_begin", "polygon_end"]) runTime(file, props[key], `${at}.${key}`);
  });
  guardMultiPolygons(file, value);
  return value as WarningsFile;
}

/** The window start: 12:00 UTC on the storm date, as `power.schema.json` pins it. */
const WINDOW_START = /^\d{4}-\d{2}-\d{2}T12:00:00Z$/;

/** A customers-out value: a whole count, or null where the source has no row. Never NaN, never a string. */
function outValue(file: string, value: unknown, path: string): void {
  if (value === null) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new DataError(file, `${path} is not a count or null`);
  }
}

/** The impact window every layer file shares: 192 steps of 15 minutes from 12:00 UTC on the storm date of its receipt. */
function guardWindow(file: string, root: Rec): void {
  const window = rec(file, root["window"], "window");
  const start = str(file, window["start"], "window.start");
  if (!WINDOW_START.test(start)) throw new DataError(file, "window.start is not 12:00 UTC");
  const stormDate = (root["receipt"] as Rec)["storm_date"];
  if (start.slice(0, 10) !== stormDate) {
    throw new DataError(file, `window.start is on ${start.slice(0, 10)}, not the storm date ${String(stormDate)}`);
  }
  if (window["step_minutes"] !== STEP_MINUTES) throw new DataError(file, `window.step_minutes is not ${STEP_MINUTES}`);
  if (window["steps"] !== STEPS) throw new DataError(file, `window.steps is not ${STEPS}`);
}

export function guardPower(value: unknown): PowerFile {
  const file = "power.json";
  const root = rec(file, value, "power");
  guardReceipt(file, root["receipt"]);
  guardWindow(file, root);
  if (root["source"] !== "eaglei" && root["source"] !== "odin") {
    throw new DataError(file, "source is not eaglei or odin");
  }
  if (root["source"] === "eaglei") {
    if (root["utilities"] !== null) throw new DataError(file, "utilities is not null");
  } else if (list(file, root["utilities"], "utilities").length === 0) {
    throw new DataError(file, "utilities is empty");
  } else {
    (root["utilities"] as unknown[]).forEach((item, i) => str(file, item, `utilities[${i}]`));
  }
  const counties = list(file, root["counties"], "counties");
  if (counties.length !== METRO_FIPS.length) {
    throw new DataError(file, `counties has ${counties.length} entries, not ${METRO_FIPS.length}`);
  }
  counties.forEach((item, i) => {
    const at = `counties[${i}]`;
    const county = rec(file, item, at);
    if (county["fips"] !== METRO_FIPS[i]) throw new DataError(file, `${at}.fips is not ${METRO_FIPS[i]}`);
    str(file, county["name"], `${at}.name`);
    const customers = num(file, county["customers"], `${at}.customers`);
    if (!Number.isInteger(customers) || customers < 1) {
      throw new DataError(file, `${at}.customers is not a count of 1 or more`);
    }
    const out = list(file, county["out"], `${at}.out`);
    if (out.length !== STEPS) throw new DataError(file, `${at}.out has ${out.length} values, not ${STEPS}`);
    for (let step = 0; step < out.length; step++) outValue(file, out[step], `${at}.out[${step}]`);
  });
  return value as PowerFile;
}

/** A ratio to the baseline: a finite number of 0 or more, or null where the signal has no point. */
function ratioValue(file: string, value: unknown, path: string): void {
  if (value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new DataError(file, `${path} is not a ratio or null`);
  }
}

export function guardInternet(value: unknown): InternetFile {
  const file = "internet.json";
  const root = rec(file, value, "internet");
  guardReceipt(file, root["receipt"]);
  guardWindow(file, root);
  if (root["signal"] !== "ping-slash24") throw new DataError(file, "signal is not ping-slash24");
  if (root["baseline_days"] !== 7) throw new DataError(file, "baseline_days is not 7");
  const counties = list(file, root["counties"], "counties");
  if (counties.length !== METRO_FIPS.length) {
    throw new DataError(file, `counties has ${counties.length} entries, not ${METRO_FIPS.length}`);
  }
  counties.forEach((item, i) => {
    const at = `counties[${i}]`;
    const county = rec(file, item, at);
    if (county["fips"] !== METRO_FIPS[i]) throw new DataError(file, `${at}.fips is not ${METRO_FIPS[i]}`);
    str(file, county["name"], `${at}.name`);
    numOrNull(file, county["baseline"], `${at}.baseline`);
    if (typeof county["baseline"] === "number" && !(county["baseline"] >= 0)) {
      throw new DataError(file, `${at}.baseline is below 0`);
    }
    const ratio = list(file, county["ratio"], `${at}.ratio`);
    if (ratio.length !== STEPS) throw new DataError(file, `${at}.ratio has ${ratio.length} values, not ${STEPS}`);
    for (let step = 0; step < ratio.length; step++) ratioValue(file, ratio[step], `${at}.ratio[${step}]`);
  });
  return value as InternetFile;
}

/** The committed county outline: a FeatureCollection with no receipt. */
export function guardOutline(value: unknown): FeatureCollection<MultiPolygon> {
  guardCollection("counties.geojson", value);
  guardMultiPolygons("counties.geojson", value);
  // the county fills and the pin read these two keys
  (value as FeatureCollection).features.forEach((feature, i) => {
    const at = `features[${i}].properties`;
    const props = rec("counties.geojson", feature.properties, at);
    for (const key of ["fips", "name"]) nonEmptyStr("counties.geojson", props[key], `${at}.${key}`);
  });
  return value as FeatureCollection<MultiPolygon>;
}

const FIPS = /^\d{5}$/;
const MESSAGE_MAX = 200;

function bool(file: string, value: unknown, path: string): void {
  if (typeof value !== "boolean") throw new DataError(file, `${path} is not a boolean`);
}

function nonEmptyStr(file: string, value: unknown, path: string): string {
  const s = str(file, value, path);
  if (s.length === 0) throw new DataError(file, `${path} is empty`);
  return s;
}

function nonNegativeOrNull(file: string, value: unknown, path: string): void {
  if (value === null) return;
  const n = num(file, value, path);
  if (n < 0) throw new DataError(file, `${path} is below 0`);
}

/** The `now` part of `/api/live`: every key the Live page reads, with the counts whole and never negative. */
export function guardLive(value: unknown): LiveFile {
  const file = "now";
  const root = rec(file, value, "now");
  if (root["kind"] !== "live") throw new DataError(file, "kind is not live");
  runTime(file, root["run_time"], "run_time");
  commit(file, root["commit"], "commit");
  const window = rec(file, root["window"], "window");
  for (const key of ["start", "end"]) runTime(file, window[key], `window.${key}`);
  const mesh = rec(file, root["mesh"], "mesh");
  nonEmptyStr(file, mesh["key"], "mesh.key");
  runTime(file, mesh["valid_time"], "mesh.valid_time");
  nonNegativeOrNull(file, mesh["max_mesh_mm"], "mesh.max_mesh_mm");
  count(file, mesh["class_count"], "mesh.class_count");
  if ((mesh["class_count"] as number) > 7) throw new DataError(file, "mesh.class_count is not a class count");
  if (root["last_hour"] !== null) {
    const hour = rec(file, root["last_hour"], "last_hour");
    nonEmptyStr(file, hour["key"], "last_hour.key");
    runTime(file, hour["valid_time"], "last_hour.valid_time");
    nonNegativeOrNull(file, hour["max_mesh_mm"], "last_hour.max_mesh_mm");
  }
  const reports = rec(file, root["reports"], "reports");
  count(file, reports["count"], "reports.count");
  nonNegativeOrNull(file, reports["max_size_in"], "reports.max_size_in");
  const warnings = rec(file, root["warnings"], "warnings");
  for (const key of ["count", "active"]) count(file, warnings[key], `warnings.${key}`);
  if ((warnings["active"] as number) > (warnings["count"] as number)) {
    throw new DataError(file, "warnings.active exceeds warnings.count");
  }
  if (root["power"] !== null) {
    const power = rec(file, root["power"], "power");
    count(file, power["customers_out"], "power.customers_out");
    const counties = list(file, power["counties"], "power.counties");
    if (counties.length > METRO_FIPS.length) {
      throw new DataError(file, "power.counties has more than 8 entries");
    }
    counties.forEach((item, i) => {
      const at = `power.counties[${i}]`;
      const row = rec(file, item, at);
      if (!FIPS.test(str(file, row["fips"], `${at}.fips`))) {
        throw new DataError(file, `${at}.fips is not a 5-digit FIPS`);
      }
      nonEmptyStr(file, row["name"], `${at}.name`);
      count(file, row["customers_out"], `${at}.customers_out`);
      const share = num(file, row["share_out"], `${at}.share_out`);
      if (share < 0 || share > 1) throw new DataError(file, `${at}.share_out is not in [0, 1]`);
    });
  }
  const sources = list(file, root["sources"], "sources");
  if (sources.length === 0) throw new DataError(file, "sources is empty");
  sources.forEach((item, i) => {
    const at = `sources[${i}]`;
    const source = rec(file, item, at);
    for (const key of ["source", "product"]) nonEmptyStr(file, source[key], `${at}.${key}`);
    bool(file, source["ok"], `${at}.ok`);
    runTime(file, source["fetched_at"], `${at}.fetched_at`);
    if (source["valid_time"] !== null) runTime(file, source["valid_time"], `${at}.valid_time`);
    if (source["message"] !== null) {
      const msg = str(file, source["message"], `${at}.message`);
      if (msg.length > MESSAGE_MAX) throw new DataError(file, `${at}.message exceeds 200 characters`);
    }
  });
  nonEmptyStr(file, root["confidence"], "confidence");
  return value as LiveFile;
}
