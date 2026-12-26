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
  /** Exact decimal int64 player ID preserved from the raw JSON token. */
  id: string;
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
  /** Exact decimal uint64 seed preserved from the raw JSON token. */
  seed: string;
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

export interface ReplayAgentActiveNode {
  plan: string;
  state?: string;
  task?: string;
  behaviour?: boolean;
}

export interface ReplayAgentPlanSnapshot {
  role: string;
  active: ReplayAgentActiveNode[];
}

export interface LiveAgentHighlight {
  agentId: string;
  agentName: string;
  teamName?: string;
  role?: string;
  colour?: string;
  planName: string;
  stateName?: string;
  taskName?: string;
}

export type ReplayFrame<TWorldFrame = Record<string, unknown>> = {
  t: number;
  tick: number;
  agentStates?: Record<string, ReplayAgentPlanSnapshot>;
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
  parseWorldHeader?: (
    raw: Record<string, unknown>,
    rawLine: string
  ) => TWorldHeader;
  parseWorldFrame?: (
    raw: Record<string, unknown>,
    rawLine: string
  ) => TWorldFrame;
  parseWorldResult?: (
    raw: Record<string, unknown>,
    rawLine: string
  ) => TWorldResult;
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

const MAX_UINT64 = 18446744073709551615n;
const MIN_INT64 = -9223372036854775808n;
const MAX_INT64 = 9223372036854775807n;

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

function parseExactUint64(
  raw: string | undefined,
  field: string,
  line: number
): string {
  if (raw === undefined || !/^(?:0|[1-9]\d*)$/.test(raw)) {
    throw new ReplayParseError(
      `expected unsigned 64-bit integer for '${field}'`,
      line
    );
  }
  const big = BigInt(raw);
  if (big < 0n || big > MAX_UINT64) {
    throw new ReplayParseError(`'${field}' out of uint64 range (${raw})`, line);
  }
  return raw;
}

function parseExactInt64(
  raw: string | undefined,
  field: string,
  line: number
): string {
  if (raw === undefined || !/^-?(?:0|[1-9]\d*)$/.test(raw)) {
    throw new ReplayParseError(`expected 64-bit integer for '${field}'`, line);
  }
  const normalized = raw === "-0" ? "0" : raw;
  const big = BigInt(normalized);
  if (big < MIN_INT64 || big > MAX_INT64) {
    throw new ReplayParseError(`'${field}' out of int64 range (${raw})`, line);
  }
  return normalized;
}

interface HeaderRawNumbers {
  seed?: string;
  playerIds: Map<string, string>;
}

/**
 * Walks an already-validated JSON line and captures exact raw number literals
 * at specific JSON paths so 64-bit integers do not lose precision in JSON.parse.
 */
function extractHeaderRawNumbers(line: string): HeaderRawNumbers {
  const result: HeaderRawNumbers = { playerIds: new Map<string, string>() };
  const len = line.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len) {
      const ch = line.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const readString = (): string => {
    const start = pos;
    pos += 1; // opening quote
    while (pos < len) {
      const ch = line.charCodeAt(pos);
      if (ch === 92) {
        pos += 2; // escaped char
      } else if (ch === 34) {
        pos += 1;
        return JSON.parse(line.slice(start, pos)) as string;
      } else {
        pos += 1;
      }
    }
    return "";
  };

  const readNumberToken = (): string => {
    const start = pos;
    while (pos < len) {
      const ch = line.charCodeAt(pos);
      if (
        (ch >= 48 && ch <= 57) ||
        ch === 45 ||
        ch === 43 ||
        ch === 46 ||
        ch === 101 ||
        ch === 69
      ) {
        pos += 1;
      } else {
        break;
      }
    }
    return line.slice(start, pos);
  };

  const path: (string | number)[] = [];

  const isSeedPath = (): boolean =>
    path.length === 2 && path[0] === "match" && path[1] === "seed";

  const playerIdKey = (): string | null => {
    if (
      path.length === 6 &&
      path[0] === "match" &&
      path[1] === "teams" &&
      typeof path[2] === "number" &&
      path[3] === "players" &&
      typeof path[4] === "number" &&
      path[5] === "id"
    ) {
      return `${path[2]}:${path[4]}`;
    }
    return null;
  };

  const walkValue = (): void => {
    skipWs();
    if (pos >= len) {
      return;
    }
    if (path.length === 1 && path[0] === "match") {
      result.seed = undefined;
      result.playerIds.clear();
    } else if (
      path.length === 2 &&
      path[0] === "match" &&
      path[1] === "teams"
    ) {
      result.playerIds.clear();
    } else if (isSeedPath()) {
      result.seed = undefined;
    } else {
      const key = playerIdKey();
      if (key !== null) {
        result.playerIds.delete(key);
      }
    }
    const ch = line.charCodeAt(pos);
    if (ch === 123) {
      // '{'
      pos += 1;
      skipWs();
      if (pos < len && line.charCodeAt(pos) === 125) {
        pos += 1;
        return;
      }
      while (pos < len) {
        skipWs();
        const key = readString();
        skipWs();
        if (pos < len && line.charCodeAt(pos) === 58) {
          pos += 1;
        }
        path.push(key);
        walkValue();
        path.pop();
        skipWs();
        if (pos < len && line.charCodeAt(pos) === 44) {
          pos += 1;
        } else if (pos < len && line.charCodeAt(pos) === 125) {
          pos += 1;
          return;
        } else {
          return;
        }
      }
    } else if (ch === 91) {
      // '['
      pos += 1;
      skipWs();
      if (pos < len && line.charCodeAt(pos) === 93) {
        pos += 1;
        return;
      }
      let index = 0;
      while (pos < len) {
        path.push(index);
        walkValue();
        path.pop();
        index += 1;
        skipWs();
        if (pos < len && line.charCodeAt(pos) === 44) {
          pos += 1;
        } else if (pos < len && line.charCodeAt(pos) === 93) {
          pos += 1;
          return;
        } else {
          return;
        }
      }
    } else if (ch === 34) {
      // '"'
      readString();
    } else if (ch === 116) {
      // true
      pos += 4;
    } else if (ch === 102) {
      // false
      pos += 5;
    } else if (ch === 110) {
      // null
      pos += 4;
    } else {
      const token = readNumberToken();
      if (isSeedPath()) {
        result.seed = token;
      } else {
        const key = playerIdKey();
        if (key !== null) {
          result.playerIds.set(key, token);
        }
      }
    }
  };

  walkValue();
  return result;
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

function parseMatchConfig(
  raw: unknown,
  rawNumbers: HeaderRawNumbers,
  line: number
): ReplayMatchConfig {
  if (!isRecord(raw)) {
    throw new ReplayParseError("expected object for 'match'", line);
  }
  if (!isRecord(raw.world)) {
    throw new ReplayParseError("expected object for 'match.world'", line);
  }
  const plugin = asString(raw.world.plugin, "match.world.plugin", line);
  const seed = parseExactUint64(rawNumbers.seed, "match.seed", line);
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
      const id = parseExactInt64(
        rawNumbers.playerIds.get(`${ti}:${pi}`),
        `match.teams[${ti}].players[${pi}].id`,
        line
      );
      return {
        name: asString(p.name, `match.teams[${ti}].players[${pi}].name`, line),
        id,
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
  const teams = Object.create(null) as Record<string, ReplayTeamProvenance>;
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
    const libraries = Object.create(null) as Record<
      string,
      ReplayLibraryProvenance
    >;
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
      this.header = this.parseHeaderObject(parsed, line, lineNo);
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
          ? this.options.parseWorldResult(parsed.result, line)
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

    let agentStates: Record<string, ReplayAgentPlanSnapshot> | undefined;
    if (hasOwn(parsed, "agentStates") && isRecord(parsed.agentStates)) {
      agentStates = Object.create(null) as Record<
        string,
        ReplayAgentPlanSnapshot
      >;
      for (const [agentName, rawSnap] of Object.entries(parsed.agentStates)) {
        if (!isRecord(rawSnap)) continue;
        const role = typeof rawSnap.role === "string" ? rawSnap.role : "";
        const active: ReplayAgentActiveNode[] = [];
        if (Array.isArray(rawSnap.active)) {
          for (const rawNode of rawSnap.active) {
            if (!isRecord(rawNode) || typeof rawNode.plan !== "string") {
              continue;
            }
            active.push({
              plan: rawNode.plan,
              ...(typeof rawNode.state === "string"
                ? { state: rawNode.state }
                : {}),
              ...(typeof rawNode.task === "string"
                ? { task: rawNode.task }
                : {}),
              ...(rawNode.behaviour === true ? { behaviour: true } : {}),
            });
          }
        }
        Object.defineProperty(agentStates, agentName, {
          value: { role, active },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    let worldFrame: TWorldFrame;
    try {
      worldFrame = this.options.parseWorldFrame
        ? this.options.parseWorldFrame(parsed, line)
        : (parsed as TWorldFrame);
    } catch (err) {
      throw wrapWorldParserError(err, lineNo);
    }

    const frame: ReplayFrame<TWorldFrame> = {
      ...worldFrame,
      t,
      tick,
      ...(agentStates ? { agentStates } : {}),
    };
    if (!agentStates && hasOwn(parsed, "agentStates")) {
      // A malformed value must not reach consumers through the world frame.
      delete frame.agentStates;
    }
    this.frames.push(frame);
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
    rawLine: string,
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
    const rawNumbers = extractHeaderRawNumbers(rawLine);
    const match = parseMatchConfig(raw.match, rawNumbers, line);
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
        ? this.options.parseWorldHeader(raw.world, rawLine)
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

/**
 * Extracts active plan/state/task highlights from a recorded replay frame so
 * `@alica/designer`'s `<PlanDesigner liveAgents={...} />` can render each
 * agent's active state directly on the plan graph.
 */
export function extractLiveAgentHighlights<
  TWorldHeader = Record<string, unknown>,
  TWorldFrame = Record<string, unknown>
>(
  frame: ReplayFrame<TWorldFrame> | null | undefined,
  header?: ReplayHeader<TWorldHeader>,
  teamColours?: Record<string, string>
): LiveAgentHighlight[] {
  if (!frame?.agentStates) return [];
  const metaByName = new Map<
    string,
    { id: string; teamName: string; colour?: string }
  >();
  if (header) {
    for (const team of header.match.teams) {
      const colour =
        teamColours &&
        Object.prototype.hasOwnProperty.call(teamColours, team.name)
          ? teamColours[team.name]
          : undefined;
      for (const p of team.players) {
        metaByName.set(p.name, { id: p.id, teamName: team.name, colour });
      }
    }
  }

  const out: LiveAgentHighlight[] = [];
  for (const [agentName, snap] of Object.entries(frame.agentStates)) {
    const meta = metaByName.get(agentName);
    for (const node of snap.active) {
      if (node.behaviour) continue;
      out.push({
        agentId: meta?.id ?? agentName,
        agentName,
        ...(meta?.teamName ? { teamName: meta.teamName } : {}),
        ...(snap.role ? { role: snap.role } : {}),
        ...(meta?.colour ? { colour: meta.colour } : {}),
        planName: node.plan,
        ...(node.state ? { stateName: node.state } : {}),
        ...(node.task ? { taskName: node.task } : {}),
      });
    }
  }
  return out;
}
