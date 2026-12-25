// Firmware transport parser. No browser APIs: also used by the Node tests.
export const MAX_LINE_LENGTH = 256;
export const MAX_ROWS = 6000; // 10 minutes at 10 rows per second
export const CSV_HEADER = 'time_ms,x_g,y_g,z_g,tilt_x_deg,tilt_y_deg,incline_deg,state';
export const STATES = ['settling', 'level', 'tilted', 'moving'];
export const DEFAULT_INFO = Object.freeze({ odrHz: 50, rangeG: 2, reportHz: 10, alarmDeg: 5, hysteresisDeg: 1, zero: false, source: 'hardware' });

const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function number(text, name, min, max) {
  if (typeof text !== 'string' || !decimal.test(text)) throw new Error(`${name}が数値ではありません`);
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${name}が範囲外です`);
  return value === 0 ? 0 : value; // "-0.00" from the firmware becomes plain 0
}

function metadata(line, prefix) {
  const fields = Object.create(null);
  if (line === prefix) return fields;
  if (!line.startsWith(prefix + ',')) throw new Error('メタデータの書式が不正です');
  for (const field of line.slice(prefix.length + 1).split(',')) {
    const match = /^([a-z][a-z0-9_]*)=([^,]+)$/.exec(field.trim());
    if (!match || Object.hasOwn(fields, match[1])) throw new Error('メタデータが不正または重複しています');
    fields[match[1]] = match[2];
  }
  return fields;
}

export function parseInfo(line) {
  const fields = metadata(line, '# tilt_info');
  const alarmDeg = number(fields.alarm_deg, 'alarm_deg', 0.1, 179.9);
  const hysteresisDeg = number(fields.hysteresis_deg, 'hysteresis_deg', 0, 179.9);
  if (hysteresisDeg >= alarmDeg) throw new Error('hysteresis_degはalarm_degより小さくしてください');
  const source = fields.source ?? 'hardware';
  if (!['hardware', 'demo'].includes(source)) throw new Error('sourceが不正です');
  if (fields.zero !== undefined && !['0', '1'].includes(fields.zero)) throw new Error('zeroが不正です');
  return {
    odrHz: number(fields.odr_hz, 'odr_hz', 1, 1600),
    rangeG: number(fields.range_g, 'range_g', 2, 16),
    reportHz: number(fields.report_hz, 'report_hz', 0.1, 100),
    alarmDeg,
    hysteresisDeg,
    zero: fields.zero === '1',
    source,
  };
}

export function parseRow(line) {
  const cells = line.split(',');
  if (cells.length !== 8) throw new Error('列数が8ではありません');
  const timeMs = number(cells[0], 'time_ms', 0, 0xffffffff);
  if (!Number.isInteger(timeMs)) throw new Error('time_msが整数ではありません');
  if (!STATES.includes(cells[7])) throw new Error('stateが不正です');
  return {
    timeMs,
    x: number(cells[1], 'x_g', -16, 16),
    y: number(cells[2], 'y_g', -16, 16),
    z: number(cells[3], 'z_g', -16, 16),
    tiltX: number(cells[4], 'tilt_x_deg', -90, 90),
    tiltY: number(cells[5], 'tilt_y_deg', -90, 90),
    incline: number(cells[6], 'incline_deg', 0, 180),
    state: cells[7],
  };
}

// Streaming line parser. The stream has no framing: the viewer may connect
// in the middle of a line, so the first line after a reset is allowed to be
// unreadable without being counted.
export class TiltParser {
  constructor({ onRow = () => {}, onInfo = () => {}, onEvent = () => {}, onIgnored = () => {} } = {}) {
    this.onRow = onRow;
    this.onInfo = onInfo;
    this.onEvent = onEvent;
    this.onIgnored = onIgnored;
    this.reset();
  }

  reset() {
    this.buffer = '';
    this.overflow = false;
    this.firstLine = true;
    this.ignored = 0;
  }

  feed(text) {
    this.buffer += text;
    for (;;) {
      const end = this.buffer.indexOf('\n');
      if (end < 0) break;
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      const tooLong = this.overflow || line.length > MAX_LINE_LENGTH;
      this.overflow = false;
      if (tooLong) this.ignore('長すぎる行');
      else this.line(line);
      this.firstLine = false;
    }
    if (this.buffer.length > MAX_LINE_LENGTH) {
      // Drop the oversized fragment now; the rest of that line is skipped too.
      this.buffer = '';
      this.overflow = true;
    }
  }

  ignore(reason) {
    if (this.firstLine) return;
    this.ignored += 1;
    this.onIgnored({ reason, count: this.ignored });
  }

  line(raw) {
    const line = raw.replace(/^\uFEFF/, '').replace(/\r$/, '').trim();
    if (line === '' || line === CSV_HEADER) return;
    try {
      if (line.startsWith('#')) this.comment(line);
      else this.onRow(parseRow(line));
    } catch (failure) {
      this.ignore(failure.message);
    }
  }

  comment(line) {
    const type = /^# ([a-z_]+)(?:,|$)/.exec(line)?.[1];
    if (type === 'tilt_info') {
      this.onInfo(parseInfo(line));
    } else if (type === 'zero_set' || type === 'zero_cleared') {
      this.onEvent({ type });
    } else if (type === 'zero_rejected' || type === 'fatal') {
      this.onEvent({ type, reason: metadata(line, `# ${type}`).reason ?? 'unknown' });
    }
    // Other comment lines are human-readable boot messages.
  }
}

export function infoLine(info) {
  return `# tilt_info,odr_hz=${info.odrHz},range_g=${info.rangeG},report_hz=${info.reportHz},alarm_deg=${info.alarmDeg.toFixed(1)},hysteresis_deg=${info.hysteresisDeg.toFixed(1)},zero=${info.zero ? 1 : 0},source=${info.source}`;
}

export function rowLine(row) {
  return [row.timeMs, row.x.toFixed(4), row.y.toFixed(4), row.z.toFixed(4), row.tiltX.toFixed(2), row.tiltY.toFixed(2), row.incline.toFixed(2), row.state].join(',');
}

export function rowsToCsv(info, rows) {
  return [infoLine(info), CSV_HEADER, ...rows.map(rowLine)].join('\n') + '\n';
}

const degrees = (radians) => radians * 180 / Math.PI;

// The same formulas as src/TiltEstimator.h, for a gravity vector in g.
export function anglesFromGravity(x, y, z) {
  return {
    tiltX: degrees(Math.atan2(x, Math.hypot(y, z))),
    tiltY: degrees(Math.atan2(y, Math.hypot(x, z))),
    incline: degrees(Math.atan2(Math.hypot(x, y), z)),
  };
}

// Where the bubble sits in the round vial, as a fraction of its radius.
// A bubble rises, so it moves toward the raised side. For a unit gravity
// vector gx = sin(tilt_x) and gy = sin(tilt_y), which gives the direction;
// the distance from the centre is the incline.
export function bubblePosition(row, rangeDeg, rotationDeg = 0) {
  const gx = Math.sin(row.tiltX * Math.PI / 180);
  const gy = Math.sin(row.tiltY * Math.PI / 180);
  const length = Math.hypot(gx, gy);
  const distance = Math.min(1, row.incline / rangeDeg);
  if (length < 1e-9) return { x: 0, y: 0, clipped: row.incline > rangeDeg };
  const turn = rotationDeg * Math.PI / 180;
  const ux = gx / length, uy = gy / length;
  return {
    x: (ux * Math.cos(turn) - uy * Math.sin(turn)) * distance,
    y: (ux * Math.sin(turn) + uy * Math.cos(turn)) * distance,
    clipped: row.incline > rangeDeg,
  };
}

export const DEMO_INFO = Object.freeze({ ...DEFAULT_INFO, source: 'demo' });
export const DEMO_PERIOD_MS = 40000;

// Generated motion for trying the display without a board. Not a measurement.
// 0-12 s: nearly level, 12-22 s: tilts past the alarm and back,
// 26-29 s: shaken, then level again. Repeats every 40 s.
export function createDemoRow(timeMs, info = DEMO_INFO) {
  const t = (timeMs % DEMO_PERIOD_MS) / 1000;
  const wobble = 0.6 * Math.sin(t * 0.9);
  let incline = 1.2 + wobble * 0.5;
  if (t >= 12 && t < 22) incline += 7 * Math.sin((t - 12) / 10 * Math.PI) ** 2;
  const heading = 0.5 + 0.25 * t;
  const radians = incline * Math.PI / 180;
  const shaking = t >= 26 && t < 29;
  const jitter = shaking ? 0.04 * Math.sin(t * 40) : 0;
  const x = Math.sin(radians) * Math.cos(heading) + jitter;
  const y = Math.sin(radians) * Math.sin(heading) - jitter;
  const z = Math.cos(radians);
  const angles = anglesFromGravity(x, y, z);
  let state = 'level';
  if (timeMs < 1000) state = 'settling';
  else if (t >= 26 && t < 30) state = 'moving';
  else if (t >= 12 && t < 22) {
    // Mirror the firmware hysteresis: on at alarm, off at alarm - hysteresis.
    const rising = t < 17;
    state = angles.incline >= (rising ? info.alarmDeg : info.alarmDeg - info.hysteresisDeg) ? 'tilted' : 'level';
  }
  // Round like the firmware so demo CSV files look the same as real ones.
  return parseRow(rowLine({ timeMs, x, y, z, ...angles, state }));
}
