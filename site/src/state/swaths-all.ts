import { guardSwath } from "../data/guard";
import type { StormsIndex, SwathFile } from "../data/types";
import { useSparseFiles } from "./pairs-all";

/** Every swath.geojson of the index, in `index.storms` order; one failed file leaves a null and its `itemErrors` entry. */
export function useSwathsAll(index: StormsIndex) {
  return useSparseFiles<SwathFile>(
    index.storms.map((s) => s.files.swath),
    guardSwath,
    index.run_time,
  );
}
