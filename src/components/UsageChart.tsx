import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Maximize2, X } from 'lucide-react';
import {
  Area,
  Brush,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceDot,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { clock, percent } from '../format';
import type { ProjectionPoint, WindowActivityRun, WindowBreakdown } from '../types';

export type UsageRange = 'five' | 'seven';

const MARGIN = { top: 16, right: 16, bottom: 0, left: 0 };
const Y_AXIS_WIDTH = 40;
const NAVIGATOR_HEIGHT = 30;
const NAVIGATOR_MARGIN = { top: 0, right: MARGIN.right, bottom: 0, left: Y_AXIS_WIDTH + MARGIN.left };
const TRAVELLER_WIDTH = 8;
/** Upper bound on navigator steps; a 5-hour window gets one per minute, a 7-day one every 14. */
const NAVIGATOR_STEPS = 720;
const PREFS_KEY = 'ai-usage-tracker.usage-chart';
const HOUR = 3600;
/** Nominal length of each quota window; presets this long or longer add nothing over "All". */
const WINDOW_HOURS: Record<UsageRange, number> = { five: 5, seven: 168 };
/** A preset stretches past now to the reset when the reset is this close (as a share of the preset). */
const PRESET_LOOKAHEAD = 0.25;

type Preset = '1h' | '5h' | '24h' | 'all';

const PRESETS: ReadonlyArray<{ key: Preset; label: string; hours: number | null; title: string }> = [
  { key: '1h', label: '1h', hours: 1, title: 'Last hour' },
  { key: '5h', label: '5h', hours: 5, title: 'Last 5 hours' },
  { key: '24h', label: '24h', hours: 24, title: 'Last 24 hours' },
  { key: 'all', label: 'All', hours: null, title: 'Whole window' }
];

/* ------------------------------------------------------------------
   Viewer preferences (per browser, convenience only)
   ------------------------------------------------------------------ */

interface ChartPrefs {
  /** Last preset picked for each window length. */
  presets: Partial<Record<UsageRange, Preset>>;
  autoscale: boolean;
  projection: boolean;
}

const DEFAULT_PREFS: ChartPrefs = { presets: {}, autoscale: false, projection: true };

function isPreset(value: unknown): value is Preset {
  return PRESETS.some((preset) => preset.key === value);
}

function readPrefs(): ChartPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PREFS;
    const value = parsed as Record<string, unknown>;
    const stored = value.presets && typeof value.presets === 'object' ? (value.presets as Record<string, unknown>) : {};
    const presets: ChartPrefs['presets'] = {};
    if (isPreset(stored.five)) presets.five = stored.five;
    if (isPreset(stored.seven)) presets.seven = stored.seven;
    return {
      presets,
      autoscale: typeof value.autoscale === 'boolean' ? value.autoscale : DEFAULT_PREFS.autoscale,
      projection: typeof value.projection === 'boolean' ? value.projection : DEFAULT_PREFS.projection
    };
  } catch {
    // Storage can be blocked (private windows, previews); the defaults still work.
    return DEFAULT_PREFS;
  }
}

function writePrefs(prefs: ChartPrefs): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage is a convenience only.
  }
}

/* ------------------------------------------------------------------
   Data shaping
   ------------------------------------------------------------------ */

function timeLabel(timestamp: number, range: UsageRange): string {
  const date = new Date(timestamp * 1000);
  return range === 'five'
    ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString([], { weekday: 'short', hour: 'numeric' });
}

function spanLabel(start: number, end: number, range: UsageRange): string {
  const format = (timestamp: number) =>
    range === 'five'
      ? clock(timestamp)
      : new Date(timestamp * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `${format(start)} to ${format(end)}`;
}

type TrendRow = ProjectionPoint & {
  actual: number | null;
  projection: number | null;
  overLimit: number | null;
};

function buildRows(points: ProjectionPoint[]): TrendRow[] {
  const rows: TrendRow[] = points.map((point) => ({
    ...point,
    actual: point.projected ? null : point.usedPercent,
    projection: point.projected ? point.usedPercent : null,
    overLimit: !point.projected && point.usedPercent > 100 ? point.usedPercent : null
  }));
  const firstProjected = rows.findIndex((row) => row.projected);
  if (firstProjected > 0) rows[firstProjected - 1] = { ...rows[firstProjected - 1], projection: rows[firstProjected - 1].usedPercent };
  return rows;
}

type Series = ReadonlyArray<{ timestamp: number; usedPercent: number }>;

/** Linear value of a time-ordered series at `time`, or null outside its extent. */
function valueAt(series: Series, time: number): number | null {
  if (series.length === 0) return null;
  if (time < series[0].timestamp || time > series[series.length - 1].timestamp) return null;
  let low = 0;
  let high = series.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (series[middle].timestamp <= time) low = middle;
    else high = middle;
  }
  const a = series[low];
  const b = series[high];
  if (b.timestamp === a.timestamp) return b.usedPercent;
  return a.usedPercent + ((b.usedPercent - a.usedPercent) * (time - a.timestamp)) / (b.timestamp - a.timestamp);
}

/**
 * The span a preset shows: the last `hours` up to the latest sample or now. When
 * the reset (or the end of the projection) is only a little later, the span
 * stretches to it so the marker and the projected path stay in view.
 */
function presetDomain(
  hours: number,
  full: readonly [number, number],
  anchor: number,
  marker: number | null
): [number, number] {
  const length = hours * HOUR;
  let end = Math.min(Math.max(anchor, full[0]), full[1]);
  let start = end - length;
  if (start < full[0]) {
    start = full[0];
    end = Math.min(full[1], start + length);
  }
  if (marker !== null && marker > end && marker - end <= length * PRESET_LOOKAHEAD) end = Math.min(marker, full[1]);
  return [start, end];
}

function niceStep(raw: number): number {
  const base = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / base;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * base;
}

/** A padded y-domain that fits `values`, on round ticks and never below zero. */
function fittedDomain(values: number[]): { domain: [number, number]; ticks: number[] } {
  let low = Math.min(...values);
  let high = Math.max(...values);
  const minimumSpread = 4;
  if (high - low < minimumSpread) {
    const middle = (high + low) / 2;
    low = middle - minimumSpread / 2;
    high = middle + minimumSpread / 2;
  }
  const pad = (high - low) * 0.12;
  low = Math.max(0, low - pad);
  high += pad;
  const step = niceStep((high - low) / 4);
  const start = Math.max(0, Math.floor(low / step) * step);
  const end = Math.ceil(high / step) * step;
  const ticks: number[] = [];
  for (let value = start; value <= end + step / 2; value += step) ticks.push(Number(value.toFixed(6)));
  return { domain: [ticks[0], ticks[ticks.length - 1]], ticks };
}

interface Sparkline {
  /** Width of the viewBox: one unit per navigator step. */
  steps: number;
  actualLine: string;
  actualArea: string;
  projection: string;
}

/** SVG paths (viewBox `0 0 steps 100`) for the overview drawn behind the brush. */
function buildSparkline(
  steps: number,
  timeAt: (index: number) => number,
  actual: Series,
  projection: Series | null
): Sparkline {
  const actualValues: Array<number | null> = [];
  const projectedValues: Array<number | null> = [];
  for (let index = 0; index <= steps; index += 1) {
    const timestamp = timeAt(index);
    actualValues.push(valueAt(actual, timestamp));
    projectedValues.push(projection ? valueAt(projection, timestamp) : null);
  }
  const top = Math.max(100, ...actualValues.map((value) => value ?? 0), ...projectedValues.map((value) => value ?? 0));
  const y = (value: number) => (100 - (value / top) * 100).toFixed(2);
  const runs = (values: Array<number | null>) => {
    const found: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];
    values.forEach((value, index) => {
      if (value === null) {
        if (current.length > 0) found.push(current);
        current = [];
      } else {
        current.push([index, value]);
      }
    });
    if (current.length > 0) found.push(current);
    return found;
  };
  const line = (run: Array<[number, number]>) => `M${run.map(([x, value]) => `${x} ${y(value)}`).join('L')}`;
  const actualRuns = runs(actualValues);
  return {
    steps,
    actualLine: actualRuns.map(line).join(''),
    actualArea: actualRuns.map((run) => `${line(run)}L${run[run.length - 1][0]} 100L${run[0][0]} 100Z`).join(''),
    projection: runs(projectedValues).map(line).join('')
  };
}

interface Lane {
  threadId: string;
  color: string;
  title: string;
  runs: WindowActivityRun[];
}

/** Runs clipped to the visible span, as left/width percentages of it. */
function laneSegments(runs: WindowActivityRun[], start: number, end: number): Array<{ left: number; width: number }> {
  const span = Math.max(1, end - start);
  const segments: Array<{ left: number; width: number }> = [];
  for (const run of runs) {
    if (run.completedAt < start || run.startedAt > end) continue;
    const from = Math.max(run.startedAt, start);
    const to = Math.min(run.completedAt, end);
    const left = Math.min(99.6, ((from - start) / span) * 100);
    const width = Math.min(100 - left, Math.max(0.4, ((to - from) / span) * 100));
    segments.push({ left, width });
  }
  return segments;
}

/* ------------------------------------------------------------------
   Pieces
   ------------------------------------------------------------------ */

function ChartTooltip({
  active,
  payload,
  label
}: {
  active?: boolean;
  payload?: Array<{ dataKey?: string; value?: number | string }>;
  label?: number | string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const projected = payload.find((row) => row.dataKey === 'projection');
  const actual = payload.find((row) => row.dataKey === 'actual') ?? payload.find((row) => row.dataKey === 'overLimit');
  const value = actual?.value ?? projected?.value;
  if (value === undefined) return null;
  return (
    <div className="chart-tooltip">
      <span>{new Date(Number(label) * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>
      <strong>{percent(Number(value))}</strong>
      <em>{actual?.value !== undefined ? 'reported' : 'projected'}</em>
    </div>
  );
}

function NavigatorHandle({ x, y, width, height }: { x: number; y: number; width: number; height: number }) {
  const middle = x + width / 2;
  return (
    <g className="usage-navigator-handle">
      <rect x={x} y={y + 1} width={width} height={Math.max(0, height - 2)} rx={3} />
      <line x1={middle} x2={middle} y1={y + height / 2 - 5} y2={y + height / 2 + 5} />
    </g>
  );
}

interface ChartView {
  range: UsageRange;
  /** Rows inside the visible span plus one neighbour each side, so lines run to the edges. */
  rows: TrendRow[];
  resetAt: number | null;
  resetMarkers: ProjectionPoint[];
  lastActual: ProjectionPoint | null;
  domain: [number, number];
  yDomain: [number, number];
  yTicks: number[] | undefined;
  autoscale: boolean;
  showProjection: boolean;
  hasProjection: boolean;
  lanes: Lane[];
  presets: typeof PRESETS;
  mode: Preset | 'custom';
  /** Evenly spaced timestamps the brush indexes into; stable for a window. */
  navigatorGrid: Array<{ timestamp: number }>;
  sparkline: Sparkline;
  /**
   * Changes whenever the span is set from outside the brush (a preset, another
   * window). Recharts' Brush only half-follows controlled indices after a drag,
   * so the navigator chart remounts and starts from the new indices instead.
   */
  navigatorKey: string;
  brushStart: number;
  brushEnd: number;
  spanText: string;
}

interface ChartActions {
  onPreset: (preset: Preset) => void;
  onBrush: (next: { startIndex: number; endIndex: number }) => void;
  onAutoscale: () => void;
  onProjection: () => void;
}

/**
 * The controls, chart, range navigator and activity lanes. Rendered inline and
 * again inside the expand dialog; both read and write the same view state.
 */
function UsageChartBody({
  view,
  actions,
  size,
  action
}: {
  view: ChartView;
  actions: ChartActions;
  size: 'inline' | 'large';
  action: ReactNode;
}) {
  const gradientId = `usage-fill-${useId().replace(/[^\w-]/g, '')}`;
  const [domainStart, domainEnd] = view.domain;

  return (
    <div className={`usage-chart${size === 'large' ? ' usage-chart-large' : ''}`}>
      <div className="usage-chart-toolbar">
        <div className="segmented segmented-sm" role="group" aria-label="Visible range">
          {view.presets.map((preset) => (
            <button
              key={preset.key}
              type="button"
              className={view.mode === preset.key ? 'active' : ''}
              aria-pressed={view.mode === preset.key}
              title={preset.title}
              onClick={() => actions.onPreset(preset.key)}
            >
              {preset.label}
            </button>
          ))}
          {view.mode === 'custom' ? (
            <span className="segmented-custom" title="Range picked with the slider under the chart">
              Custom
            </span>
          ) : null}
        </div>
        <div className="chart-toggles">
          <button
            type="button"
            className="chart-toggle"
            aria-pressed={view.autoscale}
            onClick={actions.onAutoscale}
            title="Fit the vertical axis to the visible usage"
          >
            Fit Y axis
          </button>
          <button
            type="button"
            className="chart-toggle"
            aria-pressed={view.hasProjection && view.showProjection}
            onClick={actions.onProjection}
            disabled={!view.hasProjection}
            title={view.hasProjection ? 'Show the projected path to reset' : 'This window has no projection'}
          >
            Projection
          </button>
        </div>
        <span className="usage-chart-span">{view.spanText}</span>
        {action}
      </div>

      <div className={`chart-frame usage-chart-frame${size === 'large' ? ' usage-chart-frame-lg' : ''}`}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={view.rows} margin={MARGIN}>
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.16} />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity={0.02} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis
              dataKey="timestamp"
              type="number"
              domain={view.domain}
              allowDataOverflow
              tickFormatter={(value) => timeLabel(Number(value), view.range)}
              tick={{ fill: 'var(--ink-3)', fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              minTickGap={48}
            />
            <YAxis
              domain={view.yDomain}
              ticks={view.yTicks}
              allowDataOverflow={view.autoscale}
              tickFormatter={(value) => `${value}%`}
              tick={{ fill: 'var(--ink-3)', fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              width={Y_AXIS_WIDTH}
            />
            <Tooltip content={<ChartTooltip />} cursor={{ stroke: 'var(--line)', strokeWidth: 1 }} />
            <ReferenceLine y={100} stroke="var(--danger)" strokeOpacity={0.55} strokeWidth={1} />
            {view.resetMarkers.map((point) => (
              <ReferenceLine
                key={`reset-${point.timestamp}`}
                x={point.timestamp}
                stroke="var(--ink-3)"
                strokeWidth={1}
                label={{ value: 'reset', fill: 'var(--ink-3)', fontSize: 10, position: 'insideTopRight' }}
              />
            ))}
            {view.resetAt ? (
              <ReferenceLine
                x={view.resetAt}
                stroke="var(--ink-3)"
                strokeWidth={1}
                label={{ value: `resets ${clock(view.resetAt)}`, fill: 'var(--ink-2)', fontSize: 10, position: 'insideTopRight' }}
              />
            ) : null}
            <Area
              type="monotone"
              dataKey="actual"
              stroke="var(--accent)"
              strokeWidth={2}
              fill={`url(#${gradientId})`}
              connectNulls={false}
              isAnimationActive={false}
              activeDot={{ r: 4, fill: 'var(--accent)', stroke: 'var(--surface)', strokeWidth: 2 }}
            />
            <Line
              type="monotone"
              dataKey="overLimit"
              stroke="var(--danger)"
              strokeWidth={2}
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            {view.showProjection ? (
              <Line
                type="linear"
                dataKey="projection"
                stroke="var(--accent)"
                strokeOpacity={0.55}
                strokeWidth={1.5}
                strokeDasharray="4 4"
                dot={false}
                connectNulls
                isAnimationActive={false}
                activeDot={false}
              />
            ) : null}
            {view.lastActual ? (
              <ReferenceDot
                x={view.lastActual.timestamp}
                y={view.lastActual.usedPercent}
                r={4.5}
                fill="var(--accent)"
                stroke="var(--surface)"
                strokeWidth={2}
              />
            ) : null}
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      <div className="usage-navigator" style={{ height: NAVIGATOR_HEIGHT }}>
        {/* The overview sits behind the brush so the brush's own data never changes with usage. */}
        <div
          className="usage-navigator-track"
          style={{ left: NAVIGATOR_MARGIN.left, right: NAVIGATOR_MARGIN.right }}
          aria-hidden="true"
        >
          <svg
            className="usage-navigator-spark"
            viewBox={`0 0 ${view.sparkline.steps} 100`}
            preserveAspectRatio="none"
            style={{ left: TRAVELLER_WIDTH / 2, width: `calc(100% - ${TRAVELLER_WIDTH}px)` }}
          >
            <path className="usage-navigator-area" d={view.sparkline.actualArea} />
            <path className="usage-navigator-line" d={view.sparkline.actualLine} vectorEffect="non-scaling-stroke" />
            {view.showProjection ? (
              <path className="usage-navigator-projection" d={view.sparkline.projection} vectorEffect="non-scaling-stroke" />
            ) : null}
          </svg>
        </div>
        <ResponsiveContainer width="100%" height={NAVIGATOR_HEIGHT}>
          <ComposedChart
            key={view.navigatorKey}
            data={view.navigatorGrid}
            margin={NAVIGATOR_MARGIN}
            accessibilityLayer={false}
          >
            <Brush
              dataKey="timestamp"
              height={NAVIGATOR_HEIGHT}
              travellerWidth={TRAVELLER_WIDTH}
              startIndex={view.brushStart}
              endIndex={view.brushEnd}
              onChange={actions.onBrush}
              stroke="var(--accent)"
              fill="transparent"
              traveller={NavigatorHandle}
              tickFormatter={() => ''}
              ariaLabel={`Zoom range, ${view.spanText}. Use the arrow keys to move this edge.`}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {view.lanes.length > 0 ? (
        <div className="activity-lanes" style={{ paddingLeft: Y_AXIS_WIDTH + MARGIN.left, paddingRight: MARGIN.right }}>
          <span className="lanes-caption">When each chat was running</span>
          {view.lanes.map((lane) => (
            <div className="activity-lane" key={lane.threadId} title={lane.title}>
              {laneSegments(lane.runs, domainStart, domainEnd).map((segment, index) => (
                <span
                  key={`${lane.threadId}-${index}`}
                  style={{ left: `${segment.left}%`, width: `${segment.width}%`, background: lane.color }}
                />
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------
   Chart
   ------------------------------------------------------------------ */

interface UsageChartProps {
  points: ProjectionPoint[];
  range: UsageRange;
  resetAt: number | null;
  breakdown: WindowBreakdown | null;
  colors: Map<string, string>;
  titles: Map<string, string>;
  now: number;
}

export function UsageChart({ points, range, resetAt, breakdown, colors, titles, now }: UsageChartProps) {
  const [prefs, setPrefs] = useState<ChartPrefs>(readPrefs);
  /** A span picked with the brush, tied to the window it was picked in. */
  const [custom, setCustom] = useState<{ key: string; start: number; end: number } | null>(null);
  /** Bumped on every preset pick so the brush restarts from the preset's span. */
  const [presetEpoch, setPresetEpoch] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    writePrefs(prefs);
  }, [prefs]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (expanded && dialog && !dialog.open) dialog.showModal();
  }, [expanded]);

  const rows = useMemo(() => buildRows(points), [points]);
  const actualPoints = useMemo(() => points.filter((point) => !point.projected), [points]);
  const projectionSeries = useMemo(() => {
    const projected = points.filter((point) => point.projected);
    const last = actualPoints.at(-1);
    return projected.length > 0 && last ? [last, ...projected] : projected;
  }, [points, actualPoints]);
  const lastActual = actualPoints.at(-1) ?? null;
  const hasProjection = projectionSeries.length > 1;
  const showProjection = prefs.projection && hasProjection;

  const fullStart = points.length > 0 ? breakdown?.windowStartsAt ?? Math.min(...points.map((point) => point.timestamp)) : 0;
  const fullEnd = Math.max(resetAt ?? 0, now, ...points.map((point) => point.timestamp));
  const fullSpan = Math.max(1, fullEnd - fullStart);
  const windowKey = `${range}:${fullStart}:${fullEnd}`;

  const presets = useMemo(
    () => PRESETS.filter((preset) => preset.hours === null || preset.hours < WINDOW_HOURS[range]),
    [range]
  );
  const storedPreset = prefs.presets[range] ?? 'all';
  const preset: Preset = presets.some((entry) => entry.key === storedPreset) ? storedPreset : 'all';
  const activeCustom = custom && custom.key === windowKey ? custom : null;

  // Navigator grid: evenly spaced in time, so the brush moves linearly.
  const stepCount = Math.min(NAVIGATOR_STEPS, Math.max(1, Math.ceil(fullSpan / 60)));
  const timeAt = useCallback(
    (index: number) => Math.round(fullStart + (fullSpan * index) / stepCount),
    [fullStart, fullSpan, stepCount]
  );
  const indexOf = (time: number) =>
    Math.min(stepCount, Math.max(0, Math.round(((time - fullStart) / fullSpan) * stepCount)));
  const navigatorGrid = useMemo(
    () => Array.from({ length: stepCount + 1 }, (_, index) => ({ timestamp: timeAt(index) })),
    [stepCount, timeAt]
  );
  const sparkline = useMemo(
    () => buildSparkline(stepCount, timeAt, actualPoints, showProjection ? projectionSeries : null),
    [stepCount, timeAt, actualPoints, projectionSeries, showProjection]
  );

  let domain: [number, number];
  if (activeCustom) {
    domain = [Math.max(fullStart, activeCustom.start), Math.min(fullEnd, activeCustom.end)];
  } else {
    const hours = PRESETS.find((entry) => entry.key === preset)?.hours ?? null;
    if (hours === null) {
      domain = [fullStart, fullEnd];
    } else {
      const anchor = Math.max(now, lastActual?.timestamp ?? fullStart);
      const marker = resetAt ?? (showProjection ? projectionSeries.at(-1)?.timestamp ?? null : null);
      domain = presetDomain(hours, [fullStart, fullEnd], anchor, marker);
    }
  }
  if (domain[1] <= domain[0]) domain = [fullStart, fullEnd];
  const [domainStart, domainEnd] = domain;

  const brushStart = indexOf(domainStart);
  const brushEnd = Math.max(Math.min(stepCount, brushStart + 1), indexOf(domainEnd));

  const visibleRows = useMemo(() => {
    let first = rows.findIndex((row) => row.timestamp >= domainStart);
    if (first < 0) first = rows.length;
    let last = rows.length - 1;
    while (last >= 0 && rows[last].timestamp > domainEnd) last -= 1;
    return rows.slice(Math.max(0, first - 1), Math.min(rows.length, last + 2));
  }, [rows, domainStart, domainEnd]);

  const yAxis = useMemo(() => {
    const series = showProjection ? points : actualPoints;
    const fixed = {
      domain: [0, Math.ceil(Math.max(100, ...series.map((point) => point.usedPercent)) / 25) * 25] as [number, number],
      ticks: undefined
    };
    if (!prefs.autoscale) return fixed;
    const values: number[] = [];
    for (const row of rows) {
      if (row.timestamp < domainStart || row.timestamp > domainEnd) continue;
      if (row.actual !== null) values.push(row.actual);
      if (showProjection && row.projection !== null) values.push(row.projection);
    }
    for (const edge of [domainStart, domainEnd]) {
      const actualValue = valueAt(actualPoints, edge);
      if (actualValue !== null) values.push(actualValue);
      const projectedValue = showProjection ? valueAt(projectionSeries, edge) : null;
      if (projectedValue !== null) values.push(projectedValue);
    }
    return values.length > 0 ? fittedDomain(values) : fixed;
  }, [prefs.autoscale, showProjection, points, actualPoints, projectionSeries, rows, domainStart, domainEnd]);

  const lanes = useMemo<Lane[]>(() => {
    if (!breakdown) return [];
    return [...colors.entries()]
      .filter(([threadId]) => breakdown.threads.some((thread) => thread.threadId === threadId))
      .map(([threadId, color]) => ({
        threadId,
        color,
        title: titles.get(threadId) ?? 'Chat',
        runs: breakdown.activity.filter((run) => run.threadId === threadId)
      }))
      .filter((lane) => lane.runs.length > 0);
  }, [breakdown, colors, titles]);

  const actions: ChartActions = {
    onPreset: (next) => {
      setCustom(null);
      setPresetEpoch((epoch) => epoch + 1);
      setPrefs((previous) => ({ ...previous, presets: { ...previous.presets, [range]: next } }));
    },
    onBrush: ({ startIndex, endIndex }) => {
      const low = Math.min(startIndex, endIndex);
      const high = Math.max(startIndex, endIndex, Math.min(stepCount, low + 1));
      setCustom({ key: windowKey, start: timeAt(low), end: timeAt(high) });
    },
    onAutoscale: () => setPrefs((previous) => ({ ...previous, autoscale: !previous.autoscale })),
    onProjection: () => setPrefs((previous) => ({ ...previous, projection: !previous.projection }))
  };

  if (points.length < 2) {
    return <div className="chart-empty">Two or more quota samples are needed before a trend can be drawn.</div>;
  }

  const view: ChartView = {
    range,
    rows: visibleRows,
    resetAt,
    resetMarkers: actualPoints.filter((point) => point.reset),
    lastActual,
    domain,
    yDomain: yAxis.domain,
    yTicks: yAxis.ticks,
    autoscale: prefs.autoscale,
    showProjection,
    hasProjection,
    lanes,
    presets,
    mode: activeCustom ? 'custom' : preset,
    navigatorGrid,
    sparkline,
    navigatorKey: `${windowKey}|${presetEpoch}`,
    brushStart,
    brushEnd,
    spanText: spanLabel(domainStart, domainEnd, range)
  };

  const windowName = range === 'five' ? '5-hour window' : '7-day window';

  return (
    <>
      <UsageChartBody
        view={view}
        actions={actions}
        size="inline"
        action={
          <button
            type="button"
            className="icon-button usage-chart-expand"
            onClick={() => setExpanded(true)}
            aria-label="Expand chart"
            title="Expand chart"
          >
            <Maximize2 size={14} strokeWidth={1.75} />
          </button>
        }
      />
      <dialog
        ref={dialogRef}
        className="chart-dialog"
        aria-label={`Quota usage, ${windowName}`}
        onClose={() => setExpanded(false)}
        onClick={(event) => {
          // A click on the backdrop lands on the dialog itself, outside its content.
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        {expanded ? (
          <div className="chart-dialog-body">
            <header className="chart-dialog-head">
              <h3>Quota usage, {windowName}</h3>
            </header>
            <UsageChartBody
              view={view}
              actions={actions}
              size="large"
              action={
                <button
                  type="button"
                  className="icon-button usage-chart-expand"
                  onClick={() => dialogRef.current?.close()}
                  aria-label="Close expanded chart"
                  title="Close (Esc)"
                >
                  <X size={15} strokeWidth={1.75} />
                </button>
              }
            />
          </div>
        ) : null}
      </dialog>
    </>
  );
}
