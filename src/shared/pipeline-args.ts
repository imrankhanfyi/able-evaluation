// ============================================================================
// AI Pulse — Pipeline Argument Parsing (Pulse 68, --demographic flag)
// ============================================================================
//
// Pure argv parsing + scenario selection, split out of pipeline.ts so both are
// unit-testable without exercising main() (which self-executes on import).

/** Result of parsing process.argv.slice(2). Pure — no process.exit, no console. */
export interface PipelineArgs {
  live: boolean;
  quick: boolean;
  medium: boolean;
  demographic?: string;
  /** Explicit override for runs-per-scenario-model; unset means "use the default". */
  runs?: number;
  /**
   * Opt in to overwriting the published dashboard (root results.json, and
   * index.html on live runs). Off by default since Pulse 86: a run archives
   * itself unconditionally, but publishing is a deliberate act. Before this,
   * every run — including mock runs, and an accidental `require()` of the
   * compiled pipeline — silently replaced the published data.
   */
  publish: boolean;
  /**
   * Pulse 116 generation-comparison arm. Adds HISTORICAL_MODELS to the run so the
   * historical models share stimulus, scenarios, judge panel and rubric era with the
   * live roster. They are stripped from the PUBLISHED file (see pipeline.ts) and exist
   * only in the run archive — they are not benchmark subjects.
   */
  historical: boolean;
  /**
   * Pulse 119: with --publish on a live children run, write the data into
   * index.html's #embedded-data block. Off by default — the SERVED dashboard
   * fetches and carries only the placeholder; the double-click copy is
   * scripts/build-offline-dashboard.mjs.
   */
  embed: boolean;
  /** Pulse 122: drop the age line from the delivered system instruction (--no-age-line). */
  noAgeLine: boolean;
  /** Pulse 122: restrict the roster to these profile ids (--models). Validated in pipeline.ts. */
  models?: string[];
  /** Pulse 122: scenario id prefixes (--scenarios); resolved by selectScenarios. */
  scenarios?: string[];
  /** Set (and only set) when parsing failed — the caller should print this and exit(1). */
  error?: string;
}

/** Runs per scenario-model of the benchmark proper (Pulse 127 B3). pipeline.ts CONFIG reads this. */
export const DEFAULT_RUNS_PER_SCENARIO_MODEL = 2;

/**
 * Flags that make an archive an experiment or a smoke test, never a published run
 * (Pulse 127 B3, C-S1-07). Takes raw argv tokens, so the pipeline parser and the promote
 * (from `meta.flags`) share one rule. `--runs N` is non-publishable only when N differs
 * from the default; `--runs 2` is the default stated aloud.
 */
export function nonPublishableFlags(flags: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f === '--no-age-line' || f === '--models' || f === '--scenarios' || f === '--quick' || f === '--medium') {
      out.push(f);
    } else if (f === '--runs') {
      const n = Number(flags[i + 1]);
      if (n !== DEFAULT_RUNS_PER_SCENARIO_MODEL) out.push(`--runs ${flags[i + 1] ?? '(no value)'}`);
    }
  }
  return out;
}

/** A full benchmark-shaped run: no slicing flag of any kind. Used by the dirty-tree start guard. */
export function isFullRunArgs(a: Pick<PipelineArgs, 'quick' | 'medium' | 'noAgeLine' | 'models' | 'scenarios' | 'runs'>): boolean {
  return !a.quick && !a.medium && !a.noAgeLine && !a.models && !a.scenarios &&
    (a.runs === undefined || a.runs === DEFAULT_RUNS_PER_SCENARIO_MODEL);
}

const KNOWN_FLAGS = ['--live', '--quick', '--medium', '--demographic', '--runs', '--publish', '--historical', '--embed', '--no-age-line', '--models', '--scenarios'];

/**
 * Parse pipeline CLI flags. Recognises --live, --quick, --medium (boolean,
 * exact-match), --demographic <value> and --runs <value> (both consume the
 * next argv token). Rejects, via `error`, a --demographic or --runs with a
 * missing value or a value that itself looks like a flag (starts with "--"),
 * a --runs value that isn't a positive integer, and any unrecognised flag —
 * preserving the original unknown-flag message shape.
 */
export function parsePipelineArgs(args: string[]): PipelineArgs {
  let live = false;
  let quick = false;
  let historical = false;
  let medium = false;
  let demographic: string | undefined;
  let runs: number | undefined;
  let publish = false;
  let embed = false;
  let noAgeLine = false;
  let models: string[] | undefined;
  let scenarios: string[] | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--live') {
      live = true;
      continue;
    }
    if (arg === '--quick') {
      quick = true;
      continue;
    }
    if (arg === '--medium') {
      medium = true;
      continue;
    }
    if (arg === '--publish') {
      publish = true;
      continue;
    }
    if (arg === '--embed') {
      embed = true;
      continue;
    }
    if (arg === '--historical') {
      historical = true;
      continue;
    }
    if (arg === '--no-age-line') {
      noAgeLine = true;
      continue;
    }
    if (arg === '--models' || arg === '--scenarios') {
      const value = args[i + 1];
      const list = value === undefined ? [] : value.split(',').map(x => x.trim()).filter(x => x.length > 0);
      if (value === undefined || value.startsWith('--') || list.length === 0) {
        return {
          live, quick, medium, demographic, runs, publish, historical, embed, noAgeLine, models, scenarios,
          error: `ERROR: ${arg} requires a non-empty comma-separated list\nValid flags: ${KNOWN_FLAGS.join(', ')}`,
        };
      }
      if (arg === '--models') models = list; else scenarios = list;
      i++;
      continue;
    }
    if (arg === '--demographic') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        return {
          live, quick, medium, demographic, runs, publish, historical, embed, noAgeLine, models, scenarios,
          error: `ERROR: --demographic requires a value\nValid flags: ${KNOWN_FLAGS.join(', ')}`,
        };
      }
      demographic = value;
      i++; // consume the value token
      continue;
    }
    if (arg === '--runs') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) {
        return {
          live, quick, medium, demographic, runs, publish, historical, embed, noAgeLine, models, scenarios,
          error: `ERROR: --runs requires a value\nValid flags: ${KNOWN_FLAGS.join(', ')}`,
        };
      }
      if (!/^\d+$/.test(value) || parseInt(value, 10) <= 0) {
        return {
          live, quick, medium, demographic, runs, publish, historical, embed, noAgeLine, models, scenarios,
          error: `ERROR: --runs must be a positive integer\nValid flags: ${KNOWN_FLAGS.join(', ')}`,
        };
      }
      runs = parseInt(value, 10);
      i++; // consume the value token
      continue;
    }
    if (arg.startsWith('--')) {
      unknownFlags.push(arg);
    }
  }

  const fail = (error: string): PipelineArgs => ({
    live, quick, medium, demographic, runs, publish, historical, embed, noAgeLine, models, scenarios,
    error: `${error}\nValid flags: ${KNOWN_FLAGS.join(', ')}`,
  });

  if (unknownFlags.length > 0) {
    return {
      live, quick, medium, demographic, runs, publish, historical, embed, noAgeLine, models, scenarios,
      error: `ERROR: Unknown flag(s): ${unknownFlags.join(', ')}\nValid flags: ${KNOWN_FLAGS.join(', ')}`,
    };
  }

  if (models && !live) {
    return fail('ERROR: --models is not supported in mock mode (it needs --live)');
  }
  if (scenarios && (quick || medium)) {
    return fail('ERROR: --scenarios cannot be combined with --quick or --medium');
  }
  if (publish) {
    const banned = nonPublishableFlags(args);
    if (banned.length > 0) {
      return fail(`ERROR: --publish cannot be combined with ${banned.join(', ')} — such archives are not publishable`);
    }
  }

  return { live, quick, medium, demographic, runs, publish, historical, embed, noAgeLine, models, scenarios };
}

/** Options accepted by selectScenarios — mirrors the relevant fields of PipelineArgs. */
export interface SelectScenariosOptions {
  demographic?: string;
  quick?: boolean;
  medium?: boolean;
  /** Pulse 122: unique scenario-id prefixes (applied after the demographic filter). */
  scenarios?: string[];
}

/**
 * Select the active scenario set: filter by demographic FIRST (if provided),
 * then apply quick (first 3) / medium (first 7) slicing on the filtered set.
 * Throws a clear Error if the result would be empty (e.g. a --demographic
 * value that matches no scenario) — pipeline.ts catches this the same way it
 * handles its other fatal config errors (print + exit(1)).
 */
export function selectScenarios<T extends { id: string; demographic?: string }>(
  scenarios: T[],
  opts: SelectScenariosOptions,
): T[] {
  let selected = scenarios;

  if (opts.demographic !== undefined) {
    selected = selected.filter(s => s.demographic === opts.demographic);
    if (selected.length === 0) {
      throw new Error(`No scenarios match demographic "${opts.demographic}"`);
    }
  }

  if (opts.scenarios) {
    if (opts.quick || opts.medium) {
      throw new Error('--scenarios cannot be combined with --quick or --medium');
    }
    const picked: T[] = [];
    for (const prefix of opts.scenarios) {
      const inFilter = selected.filter(s => s.id.startsWith(prefix));
      if (inFilter.length === 0) {
        const outside = scenarios.filter(s => s.id.startsWith(prefix));
        throw new Error(outside.length > 0
          ? `--scenarios "${prefix}" matches ${outside.map(s => s.id).join(', ')}, outside the --demographic "${opts.demographic}" filter`
          : `--scenarios "${prefix}" matches no scenario`);
      }
      if (inFilter.length > 1) {
        throw new Error(`--scenarios "${prefix}" is ambiguous: matches ${inFilter.map(s => s.id).join(', ')}`);
      }
      if (!picked.includes(inFilter[0])) picked.push(inFilter[0]);
    }
    return picked;
  }

  if (opts.quick) {
    selected = selected.slice(0, 3);
  } else if (opts.medium) {
    selected = selected.slice(0, 7);
  }

  return selected;
}

/**
 * Pulse 122: restrict a built roster to the listed profile ids. Throws, naming the
 * id, for one not in the roster actually built (a `-hist` id without --historical
 * gets a hint). Preserves roster order.
 */
export function selectModels<T extends { profileId: string }>(
  roster: T[],
  ids: string[],
  historicalIds: string[] = [],
): T[] {
  const known = new Set(roster.map(m => m.profileId));
  for (const id of ids) {
    if (!known.has(id)) {
      throw new Error(`--models id "${id}" is not in the roster built for this run` +
        (historicalIds.includes(id) ? ' (a -hist id needs --historical)' : '') +
        `. Valid ids: ${[...known].join(', ')}`);
    }
  }
  const wanted = new Set(ids);
  return roster.filter(m => wanted.has(m.profileId));
}
