interface Part {
  status: string;
  retry: () => void;
}

/** One line for a missing basemap and for each optional layer that failed. The map stays in use. */
export function MapNote({ basemap, parts }: { basemap: boolean; parts: Record<string, Part> }) {
  const off = Object.entries(parts).filter(([, part]) => part.status === "error");
  if (basemap && off.length === 0) return null;
  return (
    <p class="map-note">
      {basemap ? null : "No basemap file. "}
      {off.map(([name, part]) => (
        <span key={name}>
          {name} off.{" "}
          <button type="button" class="button button-small" aria-label={`Retry ${name}`} onClick={part.retry}>
            Retry
          </button>{" "}
        </span>
      ))}
    </p>
  );
}
