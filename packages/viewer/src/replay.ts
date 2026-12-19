export interface ReplayLibraryProvenance {
  path: string;
  sha256: string;
}

export interface ReplayTeamProvenance {
  plans: string;
  libraries: Record<string, ReplayLibraryProvenance>;
}

export interface ReplayProvenance {
  alicaSim: {
    version: string;
    build: string;
  };
  world?: ReplayLibraryProvenance;
  teams: Record<string, ReplayTeamProvenance>;
}

export interface ReplayPlayerConfig {
  name: string;
  id: number;
  params?: unknown;
  local?: Record<string, unknown>;
}

export interface ReplayTeamConfig {
  name: string;
  plans?: string[];
  libraries?: string[];
  roleSet?: string;
  masterPlan?: string;
  players: ReplayPlayerConfig[];
}

export interface ReplayMatchConfig {
  world: {
    plugin: string;
    params?: unknown;
  };
  seed: number;
  dt: number;
  duration: number;
  recordEvery: number;
  engine?: Record<string, unknown>;
  teams: ReplayTeamConfig[];
  effectiveConfig?: Record<string, unknown>;
}

export interface ReplayWorldHeaderBase {
  name: string;
  rulesVersion: string;
}

export type ReplayWorldHeader<TWorldHeader = Record<string, unknown>> =
  ReplayWorldHeaderBase & TWorldHeader;

export interface ReplayHeader<TWorldHeader = Record<string, unknown>> {
  format: "alica-sim-replay";
  version: 1;
  match: ReplayMatchConfig;
  provenance: ReplayProvenance;
  world: ReplayWorldHeader<TWorldHeader>;
}

export type ReplayFrame<TWorldFrame = Record<string, unknown>> = {
  t: number;
  tick: number;
} & TWorldFrame;

export interface ReplayResultLine<TWorldResult = Record<string, unknown>> {
  result: TWorldResult;
  ticks: number;
}

export interface Replay<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>,
  TWorldResult = Record<string, unknown>
> {
  header: ReplayHeader<TWorldHeader>;
  frames: ReplayFrame<TWorldFrame>[];
  result: ReplayResultLine<TWorldResult> | null;
  startTime: number;
  endTime: number;
}

export interface ReplayParseOptions<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>,
  TWorldResult = Record<string, unknown>
> {
  parseWorldHeader?: (raw: Record<string, unknown>) => TWorldHeader;
  parseWorldFrame?: (raw: Record<string, unknown>) => TWorldFrame;
  parseWorldResult?: (raw: Record<string, unknown>) => TWorldResult;
  requireResult?: boolean;
}

export class ReplayParseError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(`Replay line ${line}: ${message}`);
    this.name = "ReplayParseError";
    this.line = line;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function asFiniteNumber(value: unknown, field: string, line: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ReplayParseError(`expected finite number for '${field}'`, line);
  }
  return value;
}

function asNonNegativeInt(value: unknown, field: string, line: number): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new ReplayParseError(
      `expected non-negative integer for '${field}'`,
      line
    );
  }
  return value;
}

function asString(value: unknown, field: string, line: number): string {
  if (typeof value !== "string") {
    throw new ReplayParseError(`expected string for '${field}'`, line);
  }
  return value;
}

function parseLibraryProvenance(
  raw: unknown,
  field: string,
  line: number
): ReplayLibraryProvenance {
  if (!isRecord(raw)) {
    throw new ReplayParseError(`expected object for '${field}'`, line);
  }
  return {
    path: asString(raw.path, `${field}.path`, line),
    sha256: asString(raw.sha256, `${field}.sha256`, line),
  };
}

function parseMatchConfig(raw: unknown, line: number): ReplayMatchConfig {
  if (!isRecord(raw)) {
    throw new ReplayParseError("expected object for 'match'", line);
  }
  if (!isRecord(raw.world)) {
    throw new ReplayParseError("expected object for 'match.world'", line);
  }
  const plugin = asString(raw.world.plugin, "match.world.plugin", line);
  const seed = asFiniteNumber(raw.seed, "match.seed", line);
  const dt = asFiniteNumber(raw.dt, "match.dt", line);
  if (dt <= 0) {
    throw new ReplayParseError("'match.dt' must be positive", line);
  }
  const duration = asFiniteNumber(raw.duration, "match.duration", line);
  if (duration <= 0) {
    throw new ReplayParseError("'match.duration' must be positive", line);
  }
  const recordEvery = asNonNegativeInt(
    raw.recordEvery,
    "match.recordEvery",
    line
  );
  if (recordEvery < 1) {
    throw new ReplayParseError("'match.recordEvery' must be >= 1", line);
  }
  if (!Array.isArray(raw.teams)) {
    throw new ReplayParseError("expected array for 'match.teams'", line);
  }

  const teams: ReplayTeamConfig[] = raw.teams.map((entry, ti) => {
    if (!isRecord(entry)) {
      throw new ReplayParseError(
        `expected object for 'match.teams[${ti}]'`,
        line
      );
    }
    const name = asString(entry.name, `match.teams[${ti}].name`, line);
    if (!Array.isArray(entry.players)) {
      throw new ReplayParseError(
        `expected array for 'match.teams[${ti}].players'`,
        line
      );
    }
    const players: ReplayPlayerConfig[] = entry.players.map((p, pi) => {
      if (!isRecord(p)) {
        throw new ReplayParseError(
          `expected object for 'match.teams[${ti}].players[${pi}]'`,
          line
        );
      }
      return {
        name: asString(p.name, `match.teams[${ti}].players[${pi}].name`, line),
        id: asFiniteNumber(p.id, `match.teams[${ti}].players[${pi}].id`, line),
        params: p.params,
        local: isRecord(p.local) ? p.local : undefined,
      };
    });
    return {
      name,
      plans: Array.isArray(entry.plans)
        ? entry.plans.filter((x): x is string => typeof x === "string")
        : undefined,
      libraries: Array.isArray(entry.libraries)
        ? entry.libraries.filter((x): x is string => typeof x === "string")
        : undefined,
      roleSet: typeof entry.roleSet === "string" ? entry.roleSet : undefined,
      masterPlan:
        typeof entry.masterPlan === "string" ? entry.masterPlan : undefined,
      players,
    };
  });

  return {
    world: { plugin, params: raw.world.params },
    seed,
    dt,
    duration,
    recordEvery,
    engine: isRecord(raw.engine) ? raw.engine : undefined,
    teams,
    effectiveConfig: isRecord(raw.effectiveConfig)
      ? raw.effectiveConfig
      : undefined,
  };
}

function parseProvenance(raw: unknown, line: number): ReplayProvenance {
  if (!isRecord(raw)) {
    throw new ReplayParseError("expected object for 'provenance'", line);
  }
  if (!isRecord(raw.alicaSim)) {
    throw new ReplayParseError(
      "expected object for 'provenance.alicaSim'",
      line
    );
  }
  const alicaSim = {
    version: asString(
      raw.alicaSim.version,
      "provenance.alicaSim.version",
      line
    ),
    build: asString(raw.alicaSim.build, "provenance.alicaSim.build", line),
  };
  const world =
    raw.world !== undefined
      ? parseLibraryProvenance(raw.world, "provenance.world", line)
      : undefined;
  if (!isRecord(raw.teams)) {
    throw new ReplayParseError("expected object for 'provenance.teams'", line);
  }
  const teams: Record<string, ReplayTeamProvenance> = {};
  for (const [teamName, teamProv] of Object.entries(raw.teams)) {
    if (!isRecord(teamProv)) {
      throw new ReplayParseError(
        `expected object for 'provenance.teams.${teamName}'`,
        line
      );
    }
    const plans = asString(
      teamProv.plans,
      `provenance.teams.${teamName}.plans`,
      line
    );
    if (!isRecord(teamProv.libraries)) {
      throw new ReplayParseError(
        `expected object for 'provenance.teams.${teamName}.libraries'`,
        line
      );
    }
    const libraries: Record<string, ReplayLibraryProvenance> = {};
    for (const [libName, libProv] of Object.entries(teamProv.libraries)) {
      libraries[libName] = parseLibraryProvenance(
        libProv,
        `provenance.teams.${teamName}.libraries.${libName}`,
        line
      );
    }
    teams[teamName] = { plans, libraries };
  }
  return { alicaSim, world, teams };
}

function wrapWorldParserError(err: unknown, line: number): ReplayParseError {
  if (err instanceof ReplayParseError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new ReplayParseError(msg, line);
}

export class ReplayBuilder<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>,
  TWorldResult = Record<string, unknown>
> {
  private readonly options: ReplayParseOptions<
    TWorldHeader,
    TWorldFrame,
    TWorldResult
  >;
  private header: ReplayHeader<TWorldHeader> | null = null;
  private readonly frames: ReplayFrame<TWorldFrame>[] = [];
  private result: ReplayResultLine<TWorldResult> | null = null;
  private lineNumber = 0;
  private buffer = "";

  constructor(
    options: ReplayParseOptions<TWorldHeader, TWorldFrame, TWorldResult> = {}
  ) {
    this.options = options;
  }

  pushChunk(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      this.pushLine(line);
      idx = this.buffer.indexOf("\n");
    }
  }

  pushLine(rawLine: string): void {
    this.lineNumber += 1;
    const lineNo = this.lineNumber;
    let line = rawLine;
    if (lineNo === 1 && line.startsWith("\uFEFF")) {
      line = line.slice(1);
    }
    line = line.trim();
    if (line.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const detail = err instanceof Error ? err.message : "invalid JSON";
      throw new ReplayParseError(`invalid JSON (${detail})`, lineNo);
    }
    if (!isRecord(parsed)) {
      throw new ReplayParseError("expected JSON object", lineNo);
    }

    if (this.header === null) {
      this.header = this.parseHeaderObject(parsed, lineNo);
      return;
    }

    if (this.result !== null) {
      throw new ReplayParseError("unexpected line after result", lineNo);
    }

    if (hasOwn(parsed, "result") && !hasOwn(parsed, "t")) {
      const ticks = asNonNegativeInt(parsed.ticks, "ticks", lineNo);
      const lastFrame = this.frames[this.frames.length - 1];
      if (lastFrame !== undefined && ticks < lastFrame.tick) {
        throw new ReplayParseError(
          `result ticks (${ticks}) precedes last frame tick (${lastFrame.tick})`,
          lineNo
        );
      }
      if (!isRecord(parsed.result)) {
        throw new ReplayParseError("expected object for 'result'", lineNo);
      }
      let worldResult: TWorldResult;
      try {
        worldResult = this.options.parseWorldResult
          ? this.options.parseWorldResult(parsed.result)
          : (parsed.result as TWorldResult);
      } catch (err) {
        throw wrapWorldParserError(err, lineNo);
      }
      this.result = { result: worldResult, ticks };
      return;
    }

    const t = asFiniteNumber(parsed.t, "t", lineNo);
    if (t < 0) {
      throw new ReplayParseError("'t' must be non-negative", lineNo);
    }
    const tick = asNonNegativeInt(parsed.tick, "tick", lineNo);
    const prev = this.frames[this.frames.length - 1];
    if (prev !== undefined) {
      if (t < prev.t) {
        throw new ReplayParseError(
          `frame time ${t} is earlier than previous frame ${prev.t}`,
          lineNo
        );
      }
      if (tick <= prev.tick) {
        throw new ReplayParseError(
          `frame tick ${tick} is not greater than previous tick ${prev.tick}`,
          lineNo
        );
      }
    }

    let worldFrame: TWorldFrame;
    try {
      worldFrame = this.options.parseWorldFrame
        ? this.options.parseWorldFrame(parsed)
        : (parsed as TWorldFrame);
    } catch (err) {
      throw wrapWorldParserError(err, lineNo);
    }

    this.frames.push({ ...worldFrame, t, tick });
  }

  snapshot(): Replay<TWorldHeader, TWorldFrame, TWorldResult> | null {
    if (this.header === null) {
      return null;
    }
    const first = this.frames[0];
    const last = this.frames[this.frames.length - 1];
    return {
      header: this.header,
      frames: this.frames.slice(),
      result: this.result,
      startTime: first ? first.t : 0,
      endTime: last ? last.t : 0,
    };
  }

  finish(): Replay<TWorldHeader, TWorldFrame, TWorldResult> {
    if (this.buffer.length > 0) {
      const remaining = this.buffer;
      this.buffer = "";
      this.pushLine(remaining);
    }
    if (this.header === null) {
      throw new ReplayParseError("empty replay (missing header)", 1);
    }
    if (this.options.requireResult && this.result === null) {
      throw new ReplayParseError(
        "missing result line",
        Math.max(1, this.lineNumber)
      );
    }
    const first = this.frames[0];
    const last = this.frames[this.frames.length - 1];
    return {
      header: this.header,
      frames: this.frames.slice(),
      result: this.result,
      startTime: first ? first.t : 0,
      endTime: last ? last.t : 0,
    };
  }

  private parseHeaderObject(
    raw: Record<string, unknown>,
    line: number
  ): ReplayHeader<TWorldHeader> {
    const format = asString(raw.format, "format", line);
    if (format !== "alica-sim-replay") {
      throw new ReplayParseError(
        `unsupported replay format '${format}' (expected 'alica-sim-replay')`,
        line
      );
    }
    const version = asNonNegativeInt(raw.version, "version", line);
    if (version !== 1) {
      throw new ReplayParseError(
        `unsupported replay version ${version} (expected 1)`,
        line
      );
    }
    const match = parseMatchConfig(raw.match, line);
    const provenance = parseProvenance(raw.provenance, line);
    if (!isRecord(raw.world)) {
      throw new ReplayParseError("expected object for 'world'", line);
    }
    const name = asString(raw.world.name, "world.name", line);
    const rulesVersion = asString(
      raw.world.rulesVersion,
      "world.rulesVersion",
      line
    );

    let worldExtras: TWorldHeader;
    try {
      worldExtras = this.options.parseWorldHeader
        ? this.options.parseWorldHeader(raw.world)
        : (raw.world as TWorldHeader);
    } catch (err) {
      throw wrapWorldParserError(err, line);
    }

    return {
      format: "alica-sim-replay",
      version: 1,
      match,
      provenance,
      world: { ...worldExtras, name, rulesVersion },
    };
  }
}

export function parseReplay<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>,
  TWorldResult = Record<string, unknown>
>(
  text: string,
  options?: ReplayParseOptions<TWorldHeader, TWorldFrame, TWorldResult>
): Replay<TWorldHeader, TWorldFrame, TWorldResult> {
  const builder = new ReplayBuilder(options);
  builder.pushChunk(text);
  return builder.finish();
}
