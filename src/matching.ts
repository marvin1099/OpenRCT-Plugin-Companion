export interface RuntimeInstallationIdentity {
  name: string;
  plugin_id?: string;
  author?: string;
  runtime_names?: string[];
  runtime_names_resolved?: boolean;
}

export interface RuntimePluginIdentity {
  name: string;
}

/**
 * Returns a loaded-plugin index for each installation, or -1 when no unique,
 * sufficiently strong match can be established.
 */
export function matchInstallationsToLoaded(
  installations: RuntimeInstallationIdentity[],
  loaded: RuntimePluginIdentity[],
): number[] {
  const matches = installations.map((installation) => {
    const names = (installation.runtime_names?.length
      ? installation.runtime_names
      : [installation.name]).map(normalizePluginName).filter(Boolean);
    if (names.length === 0) return -1;

    const exact = loaded
      .map((plugin, index) => names.includes(normalizePluginName(plugin.name)) ? index : -1)
      .filter((index) => index >= 0);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1 || installation.runtime_names_resolved === true) return -1;

    const scores = loaded.map((plugin) => {
      const target = normalizePluginName(plugin.name);
      return names.reduce((best, candidate) => Math.max(best, similarity(candidate, target)), 0);
    });
    const best = Math.max(0, ...scores);
    if (best < 0.72) return -1;
    const candidates = scores
      .map((score, index) => score === best ? index : -1)
      .filter((index) => index >= 0);
    return candidates.length === 1 ? candidates[0] : -1;
  });

  const counts = new Map<number, number>();
  for (const index of matches) {
    if (index >= 0) counts.set(index, (counts.get(index) ?? 0) + 1);
  }
  return matches.map((index) => index >= 0 && counts.get(index) === 1 ? index : -1);
}

export function normalizePluginName(name: string): string {
  return name.trim()
    .toLocaleLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^openrct2\s+/, "");
}

export function installationMatchesSearch(
  installation: RuntimeInstallationIdentity,
  query: string,
): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return true;
  return [
    installation.name,
    installation.plugin_id ?? "",
    installation.author ?? "",
    ...(installation.runtime_names ?? []),
  ].some((value) => value.toLocaleLowerCase().includes(normalizedQuery));
}

function similarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) {
    return Math.min(left.length, right.length) / Math.max(left.length, right.length);
  }
  const a = new Set(left.split(" "));
  const b = new Set(right.split(" "));
  const intersection = [...a].filter((token) => b.has(token)).length;
  return intersection / new Set([...a, ...b]).size;
}
