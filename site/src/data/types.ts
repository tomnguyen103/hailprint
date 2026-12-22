import type { FeatureCollection, MultiPolygon, Point } from "geojson";
import type { STEP_MINUTES, STEPS } from "./constants";

// Types for the published files under site/data/. The shapes follow
// src/hailprint/schemas/ and publish.py; the guards in guard.ts check them at read time.

export class DataError extends Error {
  constructor(
    public file: string,
    public reason: string,
  ) {
    super(`${file}: ${reason}`);
    this.name = "DataError";
  }
}

export type Metric = number | null;

export interface Source {
  source: string;
  product: string;
  file: string;
}

export interface Receipt {
  storm_date: string;
  sources: Source[];
  confidence: string;
  run_time: string;
  package_version: string;
}

export interface TableRow {
  threshold_mm: number;
  threshold_in: number;
  label: string;
  hits: number;
  misses: number;
  false_alarms: number;
  correct_negatives: number;
  pod: Metric;
  far: Metric;
  csi: Metric;
  hss: Metric;
  swath_km2: number;
  unverifiable_km2: number;
}

export interface StormFiles {
  swath: string;
  reports: string;
  pairs: string;
  zip_counts: string | null;
  power: string | null;
  internet: string | null;
  warnings: string | null;
}

export interface Storm {
  storm_date: string;
  report_count: number | null;
  max_size_in: number | null;
  report_source: string | null;
  max_mesh_mm: number | null;
  scored_reports: number;
  excluded_reports: number;
  table: TableRow[];
  parcel_total: number | null;
  files: StormFiles;
}

export interface StormsIndex {
  confidence: string;
  run_time: string;
  package_version: string;
  radius_km_default: number;
  radius_km_max?: number;
  storms: Storm[];
}

export interface PairsClass {
  threshold_mm: number;
  threshold_in: number;
  label: string;
  swath_km2: number;
  unverifiable_km2: number[];
}

export interface PairsReport {
  id: number;
  size_in: number;
  edge_m: number;
  dist_m: (number | null)[];
}

export interface Pairs {
  receipt: Receipt;
  radius_km_default: number;
  radius_km_max: number;
  edge_margin_m: number;
  classes: PairsClass[];
  reports: PairsReport[];
}

export interface ZipCounts {
  receipt: Receipt;
  classes: { threshold_mm: number; threshold_in: number; label: string; parcel_count: number }[];
  zips: { zip: string; threshold_mm: number; parcel_count: number }[];
}

export interface ReportProps {
  id: number;
  time: string;
  location: string;
  county: string;
  state: string;
  size_in: number;
}

export interface SwathProps {
  threshold_mm: number;
  threshold_in: number;
  label: string;
  area_km2: number;
}

export interface ReportsFile extends FeatureCollection<Point, ReportProps> {
  receipt: Receipt;
}

export interface SwathFile extends FeatureCollection<MultiPolygon, SwathProps> {
  receipt: Receipt;
}

/** The warning types the file carries: severe thunderstorm, tornado, flash flood. */
export const PHENOMENA = ["SV", "TO", "FF"] as const;
export type Phenomena = (typeof PHENOMENA)[number];

export interface WarningProps {
  phenomena: Phenomena;
  significance: "W";
  event_label: string;
  eventid: number;
  polygon_begin: string;
  polygon_end: string;
  product_id: string;
}

export interface WarningsFile extends FeatureCollection<MultiPolygon, WarningProps> {
  receipt: Receipt;
}

/** One metro county in `power.json`: customers out at each of the 192 steps, null where the source has no row. */
export interface PowerCounty {
  fips: string;
  name: string;
  customers: number;
  out: (number | null)[];
}

/** `power.json`: customers out per metro county over the impact window. `utilities` is null for EAGLE-I. */
export interface PowerFile {
  receipt: Receipt;
  window: { start: string; step_minutes: typeof STEP_MINUTES; steps: typeof STEPS };
  source: "eaglei" | "odin";
  utilities: string[] | null;
  counties: PowerCounty[];
}

/** One metro county in `internet.json`: the ratio to the 7-day baseline at each of the 192 steps, null where the signal has no point. */
export interface InternetCounty {
  fips: string;
  name: string;
  baseline: number | null;
  ratio: (number | null)[];
}

/** `internet.json`: IODA ping reachability per metro county over the impact window. */
export interface InternetFile {
  receipt: Receipt;
  window: { start: string; step_minutes: typeof STEP_MINUTES; steps: typeof STEPS };
  signal: "ping-slash24";
  baseline_days: 7;
  counties: InternetCounty[];
}

export interface SkippedLayers {
  warnings: number;
  power: number;
  internet: number;
}

/** One `publish` run in the run log, newest first in `pipeline.json`. */
export interface PipelineRun {
  run_time: string;
  package_version: string;
  storm_dates: string[];
  file_count: number;
  skipped_layers?: SkippedLayers;
  /** The git commit of the pipeline code; absent on a run before the stamp existed. */
  commit?: string;
}

export interface ArchiveYear {
  year: number;
  days: number;
  days_with_12z: number;
}

/** Archive coverage from the archive index; null until `hailprint index` ran. */
export interface ArchiveSummary {
  days: number;
  first_storm_date: string;
  last_storm_date: string;
  days_without_12z: number;
  years: ArchiveYear[];
}

export interface SourceRow {
  source: string;
  product: string;
  storm_dates: string[];
}

export interface PipelineFile {
  confidence: string;
  run_time: string;
  package_version: string;
  runs: PipelineRun[];
  archive: ArchiveSummary | null;
  sources: SourceRow[];
}

/** One row of `now.json` sources: the fetch of one source in the live run. */
export interface LiveSource {
  source: string;
  product: string;
  ok: boolean;
  fetched_at: string;
  valid_time: string | null;
  message: string | null;
}

/** One metro county in `now.json` power: the ODIN customers out now and the capped share out. */
export interface LiveCounty {
  fips: string;
  name: string;
  customers_out: number;
  share_out: number;
}

/** `live/now.json`: the live window, the MESH summary, the layer counts, the power now, and the sources (live.schema.json). */
export interface LiveFile {
  kind: "live";
  run_time: string;
  commit?: string;
  window: { start: string; end: string };
  mesh: { key: string; valid_time: string; max_mesh_mm: number | null; class_count: number };
  last_hour: { key: string; valid_time: string; max_mesh_mm: number | null } | null;
  reports: { count: number; max_size_in: number | null };
  warnings: { count: number; active: number };
  power: { customers_out: number; counties: LiveCounty[] } | null;
  sources: LiveSource[];
  files: { swath: "swath.geojson"; reports: "reports.geojson"; warnings: "warnings.geojson" };
  confidence: string;
}
