import { useCallback, useState } from "preact/hooks";
import "../styles/storms.css";
import { DATA_BASE, fetchJson } from "../data/fetch";
import { guardInternet, guardPower, guardReports } from "../data/guard";
import type { InternetFile, PowerFile, Receipt, Storm, StormsIndex } from "../data/types";
import { harrisPeak, reportTicks } from "../impact/series";
import { TABS, TAB_LABELS, go, href, type Tab } from "../router";
import { SubTabs } from "../shell/sub-tabs";
import { useSelectedCounty } from "../state/county";
import { useHeld, useLoad } from "../state/load";
import { indexMaxRadiusKm } from "../state/radius";
import { useStep } from "../time/use-step";
import { DataPane } from "./data-pane";
import { MapPane } from "./map-pane";
import { ParcelsPane } from "./parcels-pane";
import { ScopeSidebar } from "./scope-sidebar";
import { ScorePane } from "./score-pane";
import { availableCaseStudies } from "./select";
import { Stamp } from "./stamp";

// candidates.WCM_URL in the pipeline names the same file
const WCM_FILE = "1955-2025_hail.csv.zip";

interface Props {
  index: StormsIndex;
  storm: Storm;
  tab: Tab;
}

export function stormTabItems(stormDate: string, step: number) {
  return TABS.map((t) => ({
    id: t,
    label: TAB_LABELS[t],
    href: href({ area: "storms", date: stormDate, tab: t, step: t === "map" ? step : undefined }),
  }));
}

export function Workspace({ index, storm, tab }: Props) {
  const [datesOpen, setDatesOpen] = useState(false);
  const closeDates = useCallback(() => setDatesOpen(false), []);
  // The county of the power strip lives in the shared county store, apart from the step and the play state: a pick moves neither.
  const [fips, setFips] = useSelectedCounty();
  const powerFile = storm.files.power;
  const power = useLoad<PowerFile | null>(powerFile === null ? "power:none" : `${index.run_time}:${powerFile}`, (signal) =>
    powerFile === null ? Promise.resolve(null) : fetchJson(powerFile, guardPower, DATA_BASE, signal),
  );
  const internetFile = storm.files.internet;
  const internet = useLoad<InternetFile | null>(internetFile === null ? "internet:none" : `${index.run_time}:${internetFile}`, (signal) =>
    internetFile === null ? Promise.resolve(null) : fetchJson(internetFile, guardInternet, DATA_BASE, signal),
  );
  const reports = useLoad(`${index.run_time}:${storm.files.reports}`, (signal) =>
    fetchJson(storm.files.reports, guardReports, DATA_BASE, signal),
  );
  // held: a reload of the same date must not move the default step
  const heldReports = useHeld(reports, storm.storm_date);
  const firstReportStep = heldReports === null ? null : (reportTicks(heldReports)[0]?.step ?? null);
  // The map opens at the Harris power peak when the file is valid, else the earliest SPC report step, else step 48.
  const { step, setStep } = useStep(
    storm.storm_date,
    harrisPeak(useHeld(power, storm.storm_date)),
    firstReportStep,
  );
  const spcCsv = `${storm.storm_date.slice(2, 4)}${storm.storm_date.slice(5, 7)}${storm.storm_date.slice(8, 10)}.csv`;
  const indexReceipt: Receipt = {
    storm_date: storm.storm_date,
    sources: [
      {
        source: "NOAA MRMS",
        product: "MESH_Max_1440min",
        file: `swaths-${storm.storm_date}.parquet`,
      },
      {
        source: "SPC",
        product: storm.report_source === "wcm" ? "WCM hail (wcm)" : "daily hail (spc-daily)",
        file: storm.report_source === "wcm" ? WCM_FILE : spcCsv,
      },
    ],
    confidence: index.confidence,
    run_time: index.run_time,
    package_version: index.package_version,
  };
  const caseStudies = availableCaseStudies(index.storms);

  let pane;
  if (tab === "map") {
    pane = (
      <MapPane
        storm={storm}
        runTime={index.run_time}
        reports={reports}
        power={power}
        internet={internet}
        step={step}
        onStep={setStep}
        fips={fips}
        onCounty={setFips}
      />
    );
  }
  else if (tab === "parcels") pane = <ParcelsPane storm={storm} index={index} runTime={index.run_time} />;
  else if (tab === "score")
    pane = (
      <ScorePane
        storm={storm}
        runTime={index.run_time}
        radiusKm={index.radius_km_default}
        maxRadiusKm={indexMaxRadiusKm(index)}
        reports={reports}
      />
    );
  else pane = <DataPane storm={storm} runTime={index.run_time} reports={reports} power={power} internet={internet} fips={fips} onCounty={setFips} />;

  return (
    <div class="workspace">
      <div class="scope-rail">
        <button
          type="button"
          class="button button-small"

          aria-expanded={datesOpen}
          aria-controls="storms-scope"
          onClick={() => setDatesOpen(true)}
        >
          Dates
        </button>
      </div>
      <ScopeSidebar storms={index.storms} current={storm} tab={tab} open={datesOpen} onClose={closeDates} />
      <div>
        <h1 class="visually-hidden">Storms, {storm.storm_date}</h1>
        {caseStudies.length > 0 ? (
          <div class="case-studies-bar" role="group" aria-label="Field-note case studies">
            <span class="case-studies-label">Case studies</span>
            <div class="case-studies-pills">
              {caseStudies.map((cs) => {
                const active = cs.storm_date === storm.storm_date;
                return (
                  <button
                    key={cs.storm_date}
                    type="button"
                    class="button button-small case-study-pill"
                    aria-pressed={active}
                    title={cs.summary}
                    onClick={() => {
                      go(href({ area: "storms", date: cs.storm_date, tab: cs.defaultTab }));
                    }}
                  >
                    <span class="mono">{cs.storm_date}</span>{cs.title.slice(cs.storm_date.length)}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        <Stamp
          storm={storm}
          reports={reports}
          step={tab === "map" ? step : null}
          indexReceipt={indexReceipt}
          datesOpen={datesOpen}
          onOpenDates={() => setDatesOpen(true)}
        />
        <SubTabs
          label="Storm panes"
          tabs={stormTabItems(storm.storm_date, step)}
          selected={tab}
        />
        <section class="pane" data-primary-region>
          <h2 class="visually-hidden">{TAB_LABELS[tab]}</h2>
          {pane}
        </section>
      </div>
    </div>
  );
}
