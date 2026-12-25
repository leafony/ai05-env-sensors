import { TiltParser, rowsToCsv, bubblePosition, createDemoRow, DEFAULT_INFO, DEMO_INFO, MAX_ROWS } from './tilt.mjs';

const byId = (id) => document.getElementById(id);
const ui = Object.fromEntries(['connect', 'disconnect', 'demo', 'connection-status', 'support', 'error', 'state', 'source-banner', 'vial', 'range', 'rotation', 'incline', 'tilt-x', 'tilt-y', 'state-detail', 'zero', 'clear-zero', 'zero-status', 'row-count', 'save', 'clear', 'chart', 'empty-chart', 'ignored'].map((id) => [id, byId(id)]));
const colors = { incline: '#6d46a8', tiltX: '#d34848', tiltY: '#198363' };
const HISTORY_MS = 60000;
const STALE_MS = 1500;
const stateText = {
  settling: ['準備中', '起動直後の1秒間は、基板を静止させたままにしてください。'],
  level: ['水平', '傾斜角はしきい値より小さい状態です。'],
  tilted: ['傾いています', '傾斜角がしきい値以上になりました。'],
  moving: ['移動中', '基板が動いています。静止して約1秒たつと角度の判定に戻ります。'],
};

let rows = [];
let info = { ...DEFAULT_INFO };
let infoKnown = false;
let origin = null; // 'serial' | 'demo'
let lastRowAt = 0;
let port = null;
let reader = null;
let writer = null;
let readTask = null;
let connecting = false;
let stopping = false;
let fatal = false;
let demoTimer = null;
let demoTimeMs = 0;
let drawQueued = false;

function error(message) {
  ui.error.textContent = message;
  ui.error.hidden = false;
}

function clearError() {
  ui.error.hidden = true;
  ui.error.textContent = '';
}

function connectionStatus(message) {
  ui['connection-status'].textContent = message;
  ui['connection-status'].classList.toggle('connected', Boolean(port));
}

function buttons() {
  ui.connect.disabled = !('serial' in navigator) || connecting || Boolean(port);
  ui.disconnect.disabled = !port || stopping;
  ui.demo.disabled = connecting || Boolean(port);
  ui.demo.textContent = demoTimer ? 'デモを止める' : 'デモを見る';
  const canCommand = Boolean(port && writer) && !stopping && !fatal;
  ui.zero.disabled = !canCommand;
  ui['clear-zero'].disabled = !canCommand || !info.zero;
  ui.save.disabled = rows.length === 0;
  ui.clear.disabled = rows.length === 0;
}

function zeroStatus() {
  ui['zero-status'].textContent = info.zero
    ? '0°の基準：設定した姿勢（リセットすると水平に戻ります）'
    : '0°の基準：水平（センサの値そのまま）';
}

function clearRows() {
  rows = [];
  parser.ignored = 0;
  ui.ignored.hidden = true;
  render();
}

function startSource(next) {
  origin = next;
  rows = [];
  info = next === 'demo' ? { ...DEMO_INFO } : { ...DEFAULT_INFO };
  infoKnown = next === 'demo';
  fatal = false;
  parser.reset();
  ui.ignored.hidden = true;
  ui['source-banner'].hidden = next !== 'demo';
  ui['source-banner'].classList.toggle('demo', next === 'demo');
  ui['source-banner'].textContent = 'デモ・実機データではありません。表示を試すために生成した動きです。';
  zeroStatus();
  render();
}

const parser = new TiltParser({
  onRow: (row) => addRow(row),
  onInfo: (next) => {
    info = next;
    infoKnown = true;
    fatal = false;
    zeroStatus();
    buttons();
    queueDraw();
  },
  onEvent: (event) => {
    if (event.type === 'zero_set') { info = { ...info, zero: true }; clearError(); }
    if (event.type === 'zero_cleared') { info = { ...info, zero: false }; clearError(); }
    if (event.type === 'zero_rejected') {
      const reasons = { moving: '基板が動いています', settling: '起動直後の準備中です', not_1g: '加速度が1 gから外れています' };
      error(`0°の基準を設定できませんでした：${reasons[event.reason] ?? event.reason}。静止させてからもう一度押してください。`);
    }
    if (event.type === 'fatal') {
      fatal = true;
      error(`センサが停止しました（${event.reason}）。接続と電源を確認して、AP03のResetを押してください。`);
      if (port) connectionStatus('接続済み・センサが停止しています');
    }
    zeroStatus();
    buttons();
  },
  onIgnored: ({ count }) => {
    ui.ignored.hidden = false;
    ui.ignored.textContent = `読み取れなかった行が${count}行あります。ほかのサンプルが書き込まれていないか、通信速度が115200 bpsかを確認してください。`;
  },
});

function addRow(row) {
  // The board's clock restarts from 0 after Reset: begin a new record.
  if (rows.length && row.timeMs < rows.at(-1).timeMs) rows = [];
  rows.push(row);
  if (rows.length > MAX_ROWS) rows.splice(0, rows.length - MAX_ROWS);
  lastRowAt = performance.now();
  if (port && !fatal) connectionStatus('接続済み・測定中');
  render();
}

function signed(value) {
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(2)}°`;
}

function render() {
  const row = rows.at(-1);
  const stale = !row || (origin === 'serial' && performance.now() - lastRowAt > STALE_MS);
  ui.incline.textContent = row ? `${row.incline.toFixed(2)}°` : '—';
  ui['tilt-x'].textContent = row ? signed(row.tiltX) : '—';
  ui['tilt-y'].textContent = row ? signed(row.tiltY) : '—';
  const [label, detail] = row ? stateText[row.state] : ['データなし', 'シリアル接続またはデモを選ぶと、傾きを表示します。'];
  ui.state.textContent = stale && row ? (port ? '更新が止まっています' : '最後の測定値') : label;
  ui.state.className = `state-badge ${stale ? '' : row.state}`;
  ui['state-detail'].textContent = stale && row
    ? (port ? '最後に受信した値を表示しています。接続とAP03の状態を確認してください。' : '接続を解除する前に最後に受信した値です。')
    : row && row.state === 'level' || row && row.state === 'tilted'
      ? `${detail}${infoKnown ? `（しきい値 ${info.alarmDeg.toFixed(1)}°、${(info.alarmDeg - info.hysteresisDeg).toFixed(1)}°以下で水平に戻ります）` : ''}`
      : detail;
  ui['row-count'].textContent = `${rows.length}行`;
  ui['empty-chart'].hidden = rows.length > 0;
  buttons();
  queueDraw();
}

function queueDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    drawVial();
    drawChart();
  });
}

function prepare(canvas, minWidth, minHeight) {
  const bounds = canvas.getBoundingClientRect();
  const width = Math.max(minWidth, bounds.width);
  const height = Math.max(minHeight, bounds.height);
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d');
  context.scale(scale, scale);
  context.font = '11px system-ui, sans-serif';
  return { context, width, height };
}

function drawVial() {
  const { context, width, height } = prepare(ui.vial, 200, 200);
  const size = Math.min(width, height);
  const cx = width / 2, cy = height / 2;
  const radius = size / 2 - 26;
  const rangeDeg = Number(ui.range.value);
  const rotationDeg = Number(ui.rotation.value);
  const row = rows.at(-1);

  context.beginPath(); context.arc(cx, cy, radius, 0, 2 * Math.PI);
  context.fillStyle = '#f6f8fb'; context.fill();
  context.strokeStyle = '#bac8d8'; context.lineWidth = 1.5; context.stroke();

  // Scale rings at each quarter of the range.
  context.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    context.beginPath(); context.arc(cx, cy, radius * i / 4, 0, 2 * Math.PI);
    context.strokeStyle = '#e1e8f0'; context.stroke();
  }
  context.strokeStyle = '#dce4ee';
  context.beginPath(); context.moveTo(cx - radius, cy); context.lineTo(cx + radius, cy);
  context.moveTo(cx, cy - radius); context.lineTo(cx, cy + radius); context.stroke();
  // Scale labels sit inside the vial so they never collide with X+/Y+.
  context.fillStyle = '#6b7e93'; context.textAlign = 'right';
  context.fillText(`${rangeDeg / 2}°`, cx + radius / 2 - 4, cy + 14);
  context.fillText(`${rangeDeg}°`, cx + radius - 5, cy + 14);

  // Alarm threshold as a dashed ring, when it fits on the scale.
  if (infoKnown && info.alarmDeg < rangeDeg) {
    context.beginPath(); context.arc(cx, cy, radius * info.alarmDeg / rangeDeg, 0, 2 * Math.PI);
    context.setLineDash([5, 5]); context.strokeStyle = '#c08a1e'; context.lineWidth = 1.3; context.stroke();
    context.setLineDash([]);
  }

  // Axis labels follow the chosen display rotation; screen Y points down.
  const turn = rotationDeg * Math.PI / 180;
  context.font = '600 12px system-ui, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'middle';
  for (const [text, ax, ay, color] of [['X+', 1, 0, colors.tiltX], ['Y+', 0, 1, colors.tiltY]]) {
    const px = ax * Math.cos(turn) - ay * Math.sin(turn);
    const py = ax * Math.sin(turn) + ay * Math.cos(turn);
    context.fillStyle = color;
    context.fillText(text, cx + px * (radius + 14), cy - py * (radius + 14));
  }
  context.textBaseline = 'alphabetic';
  if (!row) return;

  const position = bubblePosition(row, rangeDeg, rotationDeg);
  const bubble = Math.max(10, radius * 0.12);
  const reach = radius - bubble;
  const bx = cx + position.x * reach, by = cy - position.y * reach;
  const fill = { level: '#198363', tilted: '#c0392b', moving: '#93a2b3', settling: '#93a2b3' }[row.state];
  context.beginPath(); context.arc(bx, by, bubble, 0, 2 * Math.PI);
  context.fillStyle = fill; context.globalAlpha = 0.85; context.fill(); context.globalAlpha = 1;
  context.strokeStyle = '#fff'; context.lineWidth = 2; context.stroke();
  if (position.clipped) {
    context.font = '11px system-ui, sans-serif'; context.textAlign = 'center'; context.fillStyle = '#705514';
    context.fillText('目盛りの範囲を超えています', cx, cy + radius + 20);
  }
}

function selectedSeries() {
  return [...document.querySelectorAll('input[name="series"]:checked')].map((input) => input.value);
}

function niceStep(span) {
  const raw = Math.max(span, 1) / 5;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].find((n) => n * power >= raw) * power;
}

function drawChart() {
  const { context, width, height } = prepare(ui.chart, 250, 200);
  const left = 56, right = width - 18, top = 16, bottom = height - 40;
  const series = selectedSeries();
  const latest = rows.at(-1)?.timeMs ?? 0;
  const visible = rows.filter((row) => latest - row.timeMs <= HISTORY_MS);
  const values = visible.flatMap((row) => series.map((field) => row[field]));
  if (infoKnown) values.push(info.alarmDeg);
  const min = Math.min(0, ...values), max = Math.max(2, ...values);
  const step = niceStep(max - min);
  const low = Math.floor(min / step) * step, high = Math.ceil(max / step) * step;
  const x = (timeMs) => right - (latest - timeMs) / HISTORY_MS * (right - left);
  const y = (value) => bottom - (value - low) / (high - low) * (bottom - top);

  // Shade spans where the firmware does not judge the angle.
  context.fillStyle = '#eef1f5';
  for (let i = 0; i < visible.length; i++) {
    if (visible[i].state !== 'moving' && visible[i].state !== 'settling') continue;
    const from = x(visible[i].timeMs);
    const to = i + 1 < visible.length ? x(visible[i + 1].timeMs) : from + 2;
    context.fillRect(from, top, Math.max(1, to - from), bottom - top);
  }
  context.lineWidth = 1;
  for (let value = low; value <= high + step * 0.01; value += step) {
    const py = y(value);
    context.strokeStyle = Math.abs(value) < step / 100 ? '#bac8d8' : '#e6edf4';
    context.beginPath(); context.moveTo(left, py); context.lineTo(right, py); context.stroke();
    context.fillStyle = '#6b7e93'; context.textAlign = 'right';
    context.fillText(`${value.toFixed(0)}°`, left - 10, py + 4);
  }
  for (let seconds = 0; seconds <= 60; seconds += 15) {
    const px = right - seconds * 1000 / HISTORY_MS * (right - left);
    context.strokeStyle = '#e6edf4';
    context.beginPath(); context.moveTo(px, top); context.lineTo(px, bottom); context.stroke();
    context.fillStyle = '#6b7e93'; context.textAlign = 'center';
    context.fillText(seconds ? `${seconds}秒前` : '現在', px, bottom + 18);
  }
  if (infoKnown && series.includes('incline')) {
    context.setLineDash([5, 5]); context.strokeStyle = '#c08a1e'; context.lineWidth = 1.3;
    context.beginPath(); context.moveTo(left, y(info.alarmDeg)); context.lineTo(right, y(info.alarmDeg)); context.stroke();
    context.setLineDash([]);
    context.fillStyle = '#8a6414'; context.textAlign = 'left';
    context.fillText(`しきい値 ${info.alarmDeg.toFixed(1)}°`, left + 6, y(info.alarmDeg) - 5);
  }
  if (!visible.length) return;
  context.save();
  context.beginPath(); context.rect(left, top, right - left, bottom - top); context.clip();
  const gapMs = 3 * 1000 / info.reportHz;
  for (const field of series) {
    context.beginPath(); context.strokeStyle = colors[field]; context.lineWidth = field === 'incline' ? 2.1 : 1.5;
    visible.forEach((row, index) => {
      // Do not draw a line across a pause in the data.
      if (!index || row.timeMs - visible[index - 1].timeMs > gapMs) context.moveTo(x(row.timeMs), y(row[field]));
      else context.lineTo(x(row.timeMs), y(row[field]));
    });
    context.stroke();
  }
  context.restore();
}

function stopDemo() {
  if (!demoTimer) return;
  clearInterval(demoTimer);
  demoTimer = null;
  buttons();
}

function toggleDemo() {
  if (demoTimer) { stopDemo(); return; }
  clearError();
  startSource('demo');
  demoTimeMs = 0;
  demoTimer = setInterval(() => {
    addRow(createDemoRow(demoTimeMs));
    demoTimeMs += 100;
  }, 100);
  buttons();
}

async function send(command) {
  if (!writer) return;
  try {
    await writer.write(new TextEncoder().encode(command));
  } catch (failure) {
    error(`コマンドを送信できませんでした: ${failure.message}`);
  }
}

async function readSerial(activePort) {
  const decoder = new TextDecoder();
  try {
    reader = activePort.readable.getReader();
    while (!stopping) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) parser.feed(decoder.decode(value, { stream: true }));
    }
  } catch (failure) {
    if (!stopping) error(`シリアル受信が終了しました: ${failure.message}`);
  } finally {
    try { reader?.releaseLock(); } catch { /* Reader may already be released after disconnect. */ }
    reader = null;
    try { writer?.releaseLock(); } catch { /* Writer may already be released after disconnect. */ }
    writer = null;
    try { await activePort.close(); } catch { /* Unplugged ports can already be closed. */ }
    if (port === activePort) port = null;
    stopping = false;
    connectionStatus(rows.length ? '未接続・表示中の記録はCSVで保存できます' : '未接続');
    render();
  }
}

async function connect() {
  if (port || connecting) return;
  stopDemo();
  connecting = true;
  clearError();
  buttons();
  let requestedPort;
  let opened = false;
  try {
    requestedPort = await navigator.serial.requestPort();
    await requestedPort.open({ baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', bufferSize: 8192 });
    opened = true;
    // Do not deliberately reset the board or enter its bootloader.
    await requestedPort.setSignals({ dataTerminalReady: false, requestToSend: false });
    startSource('serial');
    port = requestedPort;
    writer = port.writable.getWriter();
    stopping = false;
    connectionStatus('接続済み・データ待ち（Run側にしてResetを押してください）');
    readTask = readSerial(port);
    // Ask a board that is already running for its settings line.
    await send('i');
  } catch (failure) {
    if (opened && port !== requestedPort) { try { await requestedPort.close(); } catch { /* Report the original failure. */ } }
    if (failure.name === 'NotFoundError') connectionStatus('接続するポートが選択されませんでした');
    else { error(`接続できませんでした: ${failure.message}`); if (!port) connectionStatus('未接続'); }
  } finally {
    connecting = false;
    buttons();
  }
}

async function disconnect() {
  if (!port || stopping) return;
  stopping = true;
  buttons();
  connectionStatus('接続を解除しています…');
  try { await reader?.cancel(); } catch { /* readSerial handles unplugging. */ }
  await readTask;
}

ui.connect.addEventListener('click', connect);
ui.disconnect.addEventListener('click', disconnect);
ui.demo.addEventListener('click', toggleDemo);
ui.zero.addEventListener('click', () => { clearError(); send('z'); });
ui['clear-zero'].addEventListener('click', () => { clearError(); send('r'); });
ui.clear.addEventListener('click', clearRows);
ui.save.addEventListener('click', () => {
  if (!rows.length) return;
  const blob = new Blob([rowsToCsv(info, rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${info.source === 'demo' ? 'demo-' : ''}accel-tilt-${rows[0].timeMs}-${rows.at(-1).timeMs}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
ui.range.addEventListener('change', queueDraw);
ui.rotation.addEventListener('change', queueDraw);
document.querySelectorAll('input[name="series"]').forEach((input) => input.addEventListener('change', queueDraw));
new ResizeObserver(queueDraw).observe(ui.chart.parentElement);
new ResizeObserver(queueDraw).observe(ui.vial.parentElement);
// Show when rows stop arriving (board reset into Program mode, cable pulled).
setInterval(() => { if (origin === 'serial' && rows.length) render(); }, 1000);
if (!('serial' in navigator)) {
  ui.support.textContent = 'このブラウザーではシリアル接続を利用できません。PC版Chrome / Edgeでlocalhostから開いてください。デモはこのまま利用できます。';
}
window.addEventListener('beforeunload', (event) => {
  if (port) { event.preventDefault(); event.returnValue = ''; }
});
render();
