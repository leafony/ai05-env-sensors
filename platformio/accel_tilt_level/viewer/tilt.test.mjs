import test from 'node:test';
import assert from 'node:assert/strict';
import { TiltParser, parseInfo, parseRow, rowsToCsv, infoLine, rowLine, anglesFromGravity, bubblePosition, createDemoRow, DEFAULT_INFO, DEMO_INFO, DEMO_PERIOD_MS, CSV_HEADER, MAX_LINE_LENGTH } from './tilt.mjs';

const INFO = '# tilt_info,odr_hz=50,range_g=2,report_hz=10,alarm_deg=5.0,hysteresis_deg=1.0,zero=0,source=hardware';
const ROW = '1234,0.0012,-0.0031,0.9987,0.07,-0.18,0.19,level';

function stream(text, chunkSize = 7) {
  const rows = [], infos = [], events = [], ignored = [];
  const parser = new TiltParser({ onRow: (r) => rows.push(r), onInfo: (i) => infos.push(i), onEvent: (e) => events.push(e), onIgnored: (i) => ignored.push(i) });
  for (let i = 0; i < text.length; i += chunkSize) parser.feed(text.slice(i, i + chunkSize));
  return { parser, rows, infos, events, ignored };
}

test('firmware output survives arbitrary serial chunks, CRLF and boot messages', () => {
  const boot = '\r\n# AI05 accel_tilt_level / Leafony AP03\r\n# LIS2DW12 ready at 0x18\r\n';
  const result = stream(`${boot}${INFO}\r\n${CSV_HEADER}\r\n${ROW}\r\n1334,0.0871,0.0000,0.9962,5.00,0.00,5.00,tilted\r\n`);
  assert.equal(result.ignored.length, 0);
  assert.deepEqual(result.infos, [{ odrHz: 50, rangeG: 2, reportHz: 10, alarmDeg: 5, hysteresisDeg: 1, zero: false, source: 'hardware' }]);
  assert.equal(result.rows.length, 2);
  assert.deepEqual(result.rows[0], { timeMs: 1234, x: 0.0012, y: -0.0031, z: 0.9987, tiltX: 0.07, tiltY: -0.18, incline: 0.19, state: 'level' });
  assert.equal(result.rows[1].state, 'tilted');
});

test('a row is delivered only when its line is complete', () => {
  const { parser, rows } = stream('');
  parser.feed(ROW);
  assert.equal(rows.length, 0);
  parser.feed('\n');
  assert.equal(rows.length, 1);
});

test('connecting mid-line drops the first fragment silently, later damage is counted', () => {
  const result = stream(`.9987,0.07,-0.18,0.19,level\n${ROW}\n12,0.1,level\n${ROW}\n`);
  assert.equal(result.rows.length, 2);
  assert.equal(result.ignored.length, 1);
  assert.equal(result.ignored[0].count, 1);
});

test('zero and fatal events are reported with their reason', () => {
  const result = stream(`${ROW}\n# zero_rejected,reason=moving\n# zero_set,x_g=0.0100,y_g=-0.0200,z_g=0.9997\n# zero_cleared\n# fatal,reason=sample_timeout\n# Check I2C/power and reset the board.\n`);
  assert.deepEqual(result.events, [
    { type: 'zero_rejected', reason: 'moving' },
    { type: 'zero_set' },
    { type: 'zero_cleared' },
    { type: 'fatal', reason: 'sample_timeout' },
  ]);
  assert.equal(result.ignored.length, 0);
});

test('malformed rows are rejected field by field', () => {
  const cells = ROW.split(',');
  const withCell = (index, value) => cells.map((cell, i) => (i === index ? value : cell)).join(',');
  for (const bad of [
    withCell(0, '-1'), withCell(0, '1.5'), withCell(0, '4294967296'), withCell(1, 'NaN'), withCell(2, '1e3'),
    withCell(3, ''), withCell(4, '90.01'), withCell(5, '-91'), withCell(6, '-0.01'), withCell(6, '180.5'),
    withCell(7, 'LEVEL'), withCell(7, ''), ROW + ',extra', cells.slice(0, 7).join(','), withCell(1, '0x10'), withCell(1, ' 0.1'),
  ]) {
    assert.throws(() => parseRow(bad), undefined, bad);
  }
  assert.equal(parseRow(withCell(6, '180.00')).incline, 180);
  assert.equal(parseRow(withCell(0, '4294967295')).timeMs, 4294967295);
});

test('settings line is validated; source and zero are optional', () => {
  const minimal = parseInfo('# tilt_info,odr_hz=50,range_g=2,report_hz=10,alarm_deg=5.0,hysteresis_deg=1.0');
  assert.equal(minimal.source, 'hardware');
  assert.equal(minimal.zero, false);
  assert.equal(parseInfo(INFO.replace('zero=0', 'zero=1')).zero, true);
  assert.equal(parseInfo(INFO + ',version=2').alarmDeg, 5);
  for (const bad of [
    INFO.replace('alarm_deg=5.0', 'alarm_deg=0'), INFO.replace('hysteresis_deg=1.0', 'hysteresis_deg=5.0'),
    INFO.replace('zero=0', 'zero=yes'), INFO.replace('source=hardware', 'source=replay'),
    INFO.replace(',odr_hz=50', ''), INFO + ',zero=1', INFO.replace('range_g=2', 'range_g'),
  ]) {
    assert.throws(() => parseInfo(bad), undefined, bad);
  }
  const result = stream(`${ROW}\n${INFO.replace('alarm_deg=5.0', 'alarm_deg=abc')}\n`);
  assert.equal(result.infos.length, 0);
  assert.equal(result.ignored.length, 1);
});

test('over-long lines are dropped without unbounded buffering', () => {
  const result = stream(`${ROW}\n${'9'.repeat(MAX_LINE_LENGTH * 4)}\n${ROW}\n`, 50);
  assert.equal(result.rows.length, 2);
  assert.equal(result.ignored.length, 1);
  assert.ok(result.parser.buffer.length <= MAX_LINE_LENGTH);

  const endless = stream(`${ROW}\n${'1,'.repeat(5000)}`, 64);
  assert.ok(endless.parser.buffer.length <= MAX_LINE_LENGTH);
  endless.parser.feed(`\n${ROW}\n`);
  assert.equal(endless.rows.length, 2);
});

test('reset forgets the partial line and the damage counter', () => {
  const result = stream(`${ROW}\nbroken\n1234,0.00`);
  assert.equal(result.parser.ignored, 1);
  result.parser.reset();
  result.parser.feed(`12,-0.0031,0.9987,0.07,-0.18,0.19,level\n${ROW}\n`);
  assert.equal(result.parser.ignored, 0);
  assert.equal(result.rows.length, 2);
});

test('CSV round trip keeps every value and the demo label', () => {
  const rows = Array.from({ length: 400 }, (_, i) => createDemoRow(i * 100));
  const csv = rowsToCsv(DEMO_INFO, rows);
  const result = stream(csv, 31);
  assert.equal(result.ignored.length, 0);
  assert.equal(result.infos[0].source, 'demo');
  assert.deepEqual(result.rows, rows);
  assert.equal(infoLine(DEFAULT_INFO), INFO);
  assert.equal(rowLine(parseRow(ROW)), ROW);
});

test('angles match the firmware formulas', () => {
  const sin = (deg) => Math.sin(deg * Math.PI / 180), cos = (deg) => Math.cos(deg * Math.PI / 180);
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  let a = anglesFromGravity(sin(30), 0, cos(30));
  near(a.tiltX, 30); near(a.tiltY, 0); near(a.incline, 30);
  a = anglesFromGravity(0, -sin(10), cos(10));
  near(a.tiltX, 0); near(a.tiltY, -10); near(a.incline, 10);
  a = anglesFromGravity(0, 0, -1);
  near(a.incline, 180); near(a.tiltX, 0);
  a = anglesFromGravity(1, 0, 0);
  near(a.tiltX, 90); near(a.incline, 90);
});

test('the bubble moves toward the raised side and stops at the rim', () => {
  const row = (x, y, z) => ({ ...anglesFromGravity(x, y, z) });
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
  const sin = (deg) => Math.sin(deg * Math.PI / 180), cos = (deg) => Math.cos(deg * Math.PI / 180);

  let p = bubblePosition(row(0, 0, 1), 10);
  near(p.x, 0); near(p.y, 0); assert.equal(p.clipped, false);

  p = bubblePosition(row(sin(5), 0, cos(5)), 10); // +X raised 5 of 10 degrees
  near(p.x, 0.5); near(p.y, 0);

  p = bubblePosition(row(0, -sin(2.5), cos(2.5)), 10); // -Y raised
  near(p.x, 0); near(p.y, -0.25);

  p = bubblePosition(row(sin(8) * cos(45), sin(8) * sin(45), cos(8)), 10); // diagonal
  near(Math.hypot(p.x, p.y), 0.8); near(p.x, p.y);

  p = bubblePosition(row(sin(30), 0, cos(30)), 10); // beyond the scale
  near(p.x, 1); assert.equal(p.clipped, true);

  p = bubblePosition(row(sin(5), 0, cos(5)), 10, 90); // display turned a quarter
  near(p.x, 0); near(p.y, 0.5);
  p = bubblePosition(row(sin(5), 0, cos(5)), 10, 180);
  near(p.x, -0.5); near(p.y, 0);
});

test('demo rows are valid, labelled states cover every case and repeat', () => {
  const states = new Set();
  let maxIncline = 0;
  for (let t = 0; t < DEMO_PERIOD_MS * 2; t += 100) {
    const row = createDemoRow(t);
    assert.deepEqual(parseRow(rowLine(row)), row);
    states.add(row.state);
    maxIncline = Math.max(maxIncline, row.incline);
    if (row.state === 'tilted') assert.ok(row.incline >= DEMO_INFO.alarmDeg - DEMO_INFO.hysteresisDeg);
    if (row.state === 'level') assert.ok(row.incline < DEMO_INFO.alarmDeg);
  }
  assert.deepEqual([...states].sort(), ['level', 'moving', 'settling', 'tilted']);
  assert.ok(maxIncline > DEMO_INFO.alarmDeg && maxIncline < 10);
  assert.deepEqual({ ...createDemoRow(5000), timeMs: 0 }, { ...createDemoRow(5000 + DEMO_PERIOD_MS), timeMs: 0 });
});
