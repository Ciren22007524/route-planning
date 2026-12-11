import { actualsLimitBytes } from './actual-csv.js';
import { inspectHistory } from './history.js';
import { calibrate } from './calibrate.js';
import { reviewActuals } from './actuals.js';
import { buildDelivery, deliveryLimitBytes, openDelivery, openVersion, quickDelay, type DelayKind } from './browser-dispatch.js';
import { preflight } from './preflight.js';
import { timeScale, toTimeline, type Plan, type Timeline } from './browser-model.js';
import { simulateDelays } from './delay.js';
import { prepareDiagnosis } from './diagnose.js';
import { comparePlanVersions } from './diff.js';
import { InputError, parseProblem, parseSettings, record, type Problem } from './input.js';
import { matchOrders } from './revise.js';
import { solve } from './solve.js';
import { readValidatedPlan } from './validate.js';

type Case = { value: Record<string, unknown>; problem: Problem; name: string };
type DispatchTarget = { current: Case; plan: Plan; label: string };
type Comparison = { view: Timeline; changes?: ReturnType<typeof comparePlanVersions>; delay?: ReturnType<typeof simulateDelays>['scenarios'][number]; source?: DispatchTarget };
type ScenarioOption = { name: string; load: () => Comparison; result?: Comparison; quick?: boolean };

function control<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const mode = control<HTMLSelectElement>('mode');
const variant = control<HTMLSelectElement>('variant');
const status = control('status');
let baselineCase: Case | undefined;
let baseline: Plan | undefined;
let baselineName = '';
let otherCase: Case | undefined;
let comparison: Comparison | undefined;
let scenarioOptions: ScenarioOption[] = [];
let demo = false;
let focusVehicle = '';
let focusStop = '';
let focusSide = 0;
let generation = 0;
let workspaceView: 'timeline' | 'dispatch' | 'actuals' | 'history' = 'timeline';
let deliverySide = 0;
let downloading = false;
let lastDeliveryPlan: Plan | undefined;
const lockFiles = new WeakMap<Plan, { name: string; locks: unknown }>();
const versions = new WeakMap<Plan, Awaited<ReturnType<typeof openVersion>>>();
let history: Awaited<ReturnType<typeof inspectHistory>> | undefined;
let historySelection = '';
type Calibration = ReturnType<typeof calibrate>;
const actualReports = new WeakMap<Plan, { name: string; report: ReturnType<typeof reviewActuals>; runId: string; calibration?: Calibration }>();

function message(text = '', error = false) {
  status.textContent = text;
  status.hidden = !text;
  status.classList.toggle('error', error);
}
function operation(action: () => void) {
  try { action(); } catch (error) { message(error instanceof Error ? error.message : String(error), true); }
}
function parseFile(input: unknown, name: string): Case {
  const value = record(input, '$');
  return { value, problem: parseProblem(value), name };
}
function settings(current: Case) {
  return parseSettings(current.value.settings ?? { algorithm: 'greedy' });
}
function onFile(id: string, apply: (value: unknown, name: string) => void) {
  const input = control<HTMLInputElement>(id);
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (!file) return;
    const ticket = ++generation;
    void file.text().then(text => {
      if (ticket !== generation) return;
      operation(() => apply(JSON.parse(text) as unknown, file.name));
    }).catch(error => {
      if (ticket === generation) message(String(error), true);
    });
  });
}

function seconds(value: number) {
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor(value % 3600 / 60);
  return [hours, minutes, value % 60].map(part => String(part).padStart(2, '0')).join(':');
}
function difference(value: number): string {
  return (value > 0 ? '+' : '') + value.toLocaleString('zh-TW');
}
function number(value: number) {
  return value.toLocaleString('zh-TW');
}
function mount(tag: string, heading: string, caption?: string) {
  const panel = element('section', 'panel');
  panel.setAttribute('aria-label', tag);
  const header = element('header', 'panel-title');
  const title = element('div');
  title.append(element('h2', '', heading));
  if (caption) title.append(element('p', '', caption));
  header.append(title);
  panel.append(header);
  return { panel, header };
}
function table(headers: string[], rows: string[][]) {
  const wrap = element('div', 'table-scroll');
  const grid = element('table');
  const head = grid.createTHead().insertRow();
  for (const label of headers) {
    const cell = element('th', '', label);
    cell.scope = 'col';
    head.append(cell);
  }
  const body = grid.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    for (const value of row) line.insertCell().textContent = value;
  }
  wrap.append(grid);
  return wrap;
}
function selectRoute(side: number, vehicleId: string, stopId = '') {
  focusVehicle = vehicleId;
  focusStop = stopId;
  focusSide = side;
  workspaceView = 'timeline';
  renderDispatch();
  renderDetails(currentViews());
  (document.querySelector<HTMLTableRowElement>('.selected-stop') ?? control<HTMLSelectElement>('route-selector'))?.focus();
}
function timeline(view: Timeline, scale: ReturnType<typeof timeScale>, side: number) {
  const { panel } = mount(view.label, view.label, view.totals.vehiclesUsed + ' 台出車 · ' +
    view.totals.servedOrders + ' 筆排入 · ' + view.totals.unassignedOrders + ' 筆未排入');
  const legend = element('div', 'legend');
  for (const [name, label] of [['travel', '行車'], ['wait', '等待'], ['service', '服務'], ['risk', '零餘裕／逾時']]) {
    const item = element('span');
    item.append(element('i', name), document.createTextNode(label));
    legend.append(item);
  }
  const chart = element('div', 'chart');
  const scroll = element('div', 'chart-scroll');
  const axisRow = element('div', 'axis-row');
  const axis = element('div', 'axis');
  const duration = scale.end - scale.start;
  const percent = (value: number) => (value - scale.start) / duration * 100 + '%';
  for (let index = 0; index <= 4; index++) {
    axis.append(element('span', '', seconds(Math.floor(scale.start + duration * index / 4))));
  }
  axisRow.append(element('span', '', '車輛'), axis);
  scroll.append(axisRow);
  for (const route of view.routes) {
    const lane = element('div', 'lane');
    const label = element('div', 'lane-name');
    const choice = element('button', '', route.vehicleId);
    choice.type = 'button';
    choice.addEventListener('click', () => selectRoute(side, route.vehicleId));
    label.append(choice, element('small', '', route.stops.length + ' 站'));
    const track = element('div', 'track');
    track.setAttribute('aria-label', route.vehicleId + ' 時間軸');
    function segment(kind: string, start: number, end: number, title: string, stopId?: string, risk = false) {
      if (end <= start && stopId === undefined) return;
      const bar = stopId === undefined ? element('span') : element('button');
      bar.className = 'segment ' + kind + (risk ? ' risk' : '');
      bar.style.left = percent(start);
      bar.style.width = (end - start) / duration * 100 + '%';
      bar.title = title + ' · ' + seconds(start) + '–' + seconds(end);
      if (stopId !== undefined && bar instanceof HTMLButtonElement) {
        bar.type = 'button';
        bar.setAttribute('aria-label', bar.title);
        bar.append(element('span', 'segment-caption', stopId));
        bar.addEventListener('click', () => selectRoute(side, route.vehicleId, stopId));
      }
      track.append(bar);
    }
    if (route.departure === null || route.returnTime === null) {
      track.append(element('em', '', '未使用'));
    } else {
      let last = route.departure;
      for (const visit of route.stops) {
        segment('travel', last, visit.arrival, '前往 ' + visit.stopId);
        segment('wait', visit.arrival, visit.serviceStart, visit.stopId + ' 等待');
        const risky = visit.secondsUntilLate === 0 || (visit.lateSeconds ?? 0) > 0;
        segment('service', visit.serviceStart, visit.departure, visit.stopId + ' 服務', visit.stopId, risky);
        last = visit.departure;
      }
      segment('travel', last, route.returnTime, '返回配送中心');
      const marker = element('span', 'return-marker' + (route.returnSlack === 0 ? ' risk' : ''));
      marker.style.left = percent(route.returnTime);
      marker.title = '返倉 ' + seconds(route.returnTime);
      track.append(marker);
    }
    lane.append(label, track);
    scroll.append(lane);
  }
  if (!view.routes.length) scroll.append(element('p', 'empty', '案例沒有車輛。'));
  chart.append(scroll);
  panel.append(legend, chart);
  return panel;
}
function currentViews() {
  if (!baseline || !baselineCase) return [];
  const initial = toTimeline(baselineCase.problem, baseline, '基準計畫');
  return comparison ? [initial, comparison.view] : [initial];
}
function renderDetails(views: Timeline[]) {
  const output = control('details');
  output.replaceChildren();
  if (!views.length) return;
  if (comparison?.changes) {
    const { changes, totalsDelta } = comparison.changes;
    const { panel } = mount('方案差異', '方案差異',
      '配送 ' + difference(totalsDelta.servedOrders) + ' 筆 · 行車 ' + difference(totalsDelta.travelSeconds) +
      ' 秒 · 等待 ' + difference(totalsDelta.waitingSeconds) + ' 秒');
    const captions: Record<string, string> = {
      assigned: '新增排入', unassigned: '改為未排入', vehicleId: '車輛', sequence: '順序',
      arrival: '抵達', serviceStart: '服務開始', departure: '離開', removed: '訂單移除', added: '訂單新增', stopId: '停靠點改名',
    };
    function placement(value: typeof changes[number]['before']) {
      return value ? value.vehicleId + ' / 第 ' + value.sequence + ' 站 / ' + seconds(value.arrival) : '—';
    }
    panel.append(changes.length ? table(['停靠點', '變更', '基準 · 抵達', '比較 · 抵達', '抵達差（秒）'],
      changes.map(change => [
        change.previousStopId ? change.previousStopId + ' → ' + change.stopId : change.stopId,
        change.fields.map(field => captions[field] ?? field).join('、'),
        placement(change.before), placement(change.after), change.arrivalDeltaSeconds === null ? '—' : difference(change.arrivalDeltaSeconds),
      ])) : element('p', 'empty', '兩份計畫的配送安排相同。'));
    output.append(panel);
  }
  if (comparison?.delay) {
    const delay = comparison.delay;
    const { panel } = mount('延誤影響', '延誤影響',
      delay.totals.lateStops + ' 站逾時 · ' + delay.totals.lateReturns + ' 台晚返倉');
    panel.append(table(['車輛', '新返倉時間', '相對延誤（秒）', '超過返倉期限（秒）', '超過時間窗的停靠點'],
      delay.routes.map(route => [
        route.vehicleId, seconds(route.returnTime), number(route.returnDelaySeconds), number(route.returnLateSeconds),
        route.stops.filter(stop => stop.windowLateSeconds > 0)
          .map(stop => stop.stopId + ' +' + number(stop.windowLateSeconds) + ' 秒').join('，') || '—',
      ])));
    output.append(panel);
  }

  const selectedView = views[focusSide] ?? views[0];
  const previousVehicle = selectedView.routes.find(route => route.vehicleId === focusVehicle);
  const route = previousVehicle ?? selectedView.routes.find(item => item.stops.length) ?? selectedView.routes[0];
  const { panel, header } = mount('車輛停靠明細', '車輛停靠明細', selectedView.label);
  if (route) {
    const select = element('select', 'route-select');
    select.id = 'route-selector';
    select.setAttribute('aria-label', '選擇檢視車輛');
    for (const view of views) {
      for (const vehicle of view.routes) {
        const option = element('option', '', (views.length > 1 ? view.label + ' · ' : '') + vehicle.vehicleId);
        option.value = select.options.length.toString();
        option.selected = view === selectedView && vehicle === route;
        select.append(option);
      }
    }
    select.addEventListener('change', () => {
      const options = views.flatMap((view, side) => view.routes.map(vehicle => ({ side, id: vehicle.vehicleId })));
      const selected = options[select.selectedIndex];
      if (selected) selectRoute(selected.side, selected.id);
    });
    header.append(select);
    const note = route.departure === null || route.returnTime === null ? '未使用' :
      '出車 ' + seconds(route.departure) + ' · 返倉 ' + seconds(route.returnTime) +
      ' · ' + (route.returnLate ? '晚返倉 ' + route.returnLate + ' 秒' : '返倉餘裕 ' + route.returnSlack + ' 秒');
    header.firstElementChild?.append(element('p', '', note));
    if (route.stops.length) {
      const rows = table(['停靠點', '託運單', '抵達', '等待（秒）', '服務開始', '離開', '下游餘裕／逾時'],
        route.stops.map(stop => [stop.stopId, stop.shipmentId ?? '—', seconds(stop.arrival), number(stop.waitingSeconds),
          seconds(stop.serviceStart), seconds(stop.departure),
          stop.lateSeconds ? '逾時 ' + stop.lateSeconds + ' 秒' : stop.secondsUntilLate === undefined ? '準時' : stop.secondsUntilLate + ' 秒']));
      const selected = [...rows.querySelectorAll<HTMLTableRowElement>('tbody tr')]
        [route.stops.findIndex(stop => stop.stopId === focusStop)];
      if (selected) {
        selected.classList.add('selected-stop');
        selected.tabIndex = -1;
      }
      panel.append(rows);
    } else panel.append(element('p', 'empty', '這台車沒有已排入停靠點。'));
  } else panel.append(element('p', 'empty', '沒有可檢視的路線。'));
  output.append(panel);

  const pending = views.flatMap((view, side) => view.unassigned.map(stop => ({ view, side, stop })));
  const omissions = mount('未排入訂單', '未排入訂單', pending.length ? pending.length + ' 筆' : undefined).panel;
  if (pending.length) {
    const rows = table(['計畫', '停靠點', '託運單', '原因'], pending.map(({ view, stop }) => [
      view.label, stop.stopId, stop.shipmentId ?? '—', typeof stop.message === 'string' ? stop.message : (stop.reason ?? '—'),
    ]));
    rows.querySelectorAll('tbody tr').forEach((row, index) => {
      const { side, stop } = pending[index];
      const target = row as HTMLTableRowElement;
      target.dataset.side = String(side);
      target.dataset.pending = stop.stopId;
      target.tabIndex = -1;
    });
    omissions.append(rows);
  } else omissions.append(element('p', 'empty', '所有訂單均已排入。'));
  output.append(omissions);
}
function deliveryTargets(): DispatchTarget[] {
  if (!baseline || !baselineCase) return [];
  const targets = [{ current: baselineCase, plan: baseline, label: '基準計畫' }];
  if (comparison?.source) targets.push(comparison.source);
  return targets;
}

function openPending(side: number, stopId: string) {
  workspaceView = 'timeline';
  renderDispatch();
  const row = [...control('details').querySelectorAll<HTMLTableRowElement>('tr[data-pending]')]
    .find(item => item.dataset.side === String(side) && item.dataset.pending === stopId);
  if (row) {
    row.classList.add('selected-stop');
    row.focus();
  }
}

function downloadFile(filename: string, data: Blob) {
  const link = element('a');
  const url = URL.createObjectURL(data);
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function renderCalibration(report: Calibration | undefined, available: boolean) {
  control('calibration-form').hidden = !available;
  const output = control('calibration-data');
  output.replaceChildren();
  if (!report) return;

  const panel = element('section', 'calibration-report');
  panel.setAttribute('aria-label', '校正試算結果');
  const header = element('header', 'panel-title');
  const title = element('div');
  const { minSamples, percentile, allowDecrease } = report.calibration;
  title.append(element('h2', '', '校正試算結果'),
    element('p', '', '至少 ' + minSamples + ' 筆樣本 · P' + percentile + ' · ' + (allowDecrease ? '允許下修' : '只上調估計')));
  const exportButton = element('button', 'button secondary', '下載試算 JSON');
  exportButton.type = 'button';
  exportButton.addEventListener('click', () => downloadFile('calibration-' + report.versionId.slice(0, 12) + '.json',
    new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' })));
  header.append(title, exportButton);
  panel.append(header);

  const baseline = report.baseline.summary;
  const candidate = report.candidate.summary;
  if (!candidate) {
    panel.append(element('p', 'empty', report.candidate.status === 'lock_conflict'
      ? '候選時間與原交付鎖定衝突，沒有可比較的候選計畫。'
      : '候選時間下的鎖定可行性尚未確認。'));
  }
  const rate = (value: number | null) => value === null
    ? '—' : value.toLocaleString('zh-TW', { style: 'percent', maximumFractionDigits: 1 });
  const count = (value: number | undefined) => value === undefined ? '—' : number(value);
  const zero = (list: string[]) => list.length ? number(list.length) + ' 站 · ' + list.join('、') : '0 站';
  const rows = [
    ['排入筆數', count(baseline.servedOrders), count(candidate?.servedOrders)],
    ['排入率', rate(baseline.servedRate), candidate ? rate(candidate.servedRate) : '—'],
    ['下游零餘裕', zero(baseline.zeroDownstreamSlackStops), candidate ? zero(candidate.zeroDownstreamSlackStops) : '—'],
  ];
  const candidateReturns = new Map(candidate?.returns.map(route => [route.vehicleId, route.returnTime]));
  for (const route of baseline.returns) {
    const next = candidateReturns.get(route.vehicleId) ?? null;
    if (route.returnTime === null && next === null) continue;
    rows.push([route.vehicleId + ' 預計返倉', route.returnTime === null ? '—' : seconds(route.returnTime),
      next === null ? '—' : seconds(next)]);
  }
  panel.append(table(['指標', '原估計重算', '候選估計重算'], rows));
  const changed = report.diff?.changes.filter(change => change.fields.includes('assigned') || change.fields.includes('unassigned'));
  if (changed?.length) {
    panel.append(table(['停靠點', '排入變動'], changed.map(change =>
      [change.stopId, change.fields.includes('assigned') ? '新增排入' : '改為未排入'])));
  }
  const status = { applied: '採用候選', insufficient_samples: '樣本不足', decrease_disabled: '下修未啟用', unchanged: '數值相同' };
  const estimates = [
    ...report.travel.map(leg => ({ ...leg, label: leg.fromNodeId + ' → ' + leg.toNodeId })),
    ...report.service.map(stop => ({ ...stop, label: stop.stopId + ' 服務' })),
  ];
  panel.append(estimates.length ? table(['時間項目', '樣本數', '原估計（秒）', '實績分位（秒）', '候選（秒）', '處理'],
    estimates.map(item => [
      item.label, number(item.samples), number(item.originalSeconds), number(item.observedSeconds),
      number(item.candidateSeconds), status[item.status],
    ])) : element('p', 'empty', '此批次沒有可用於校正的完整實績時間。'));
  output.append(panel);
}

control('calibration-form').addEventListener('submit', event => {
  event.preventDefault();
  operation(() => {
    const target = deliveryTargets()[deliverySide];
    const version = target && versions.get(target.plan);
    const data = target && actualReports.get(target.plan);
    if (!target || !version || !data) return;
    data.calibration = calibrate(version, data.report, {
      minSamples: control<HTMLInputElement>('calibration-samples').valueAsNumber,
      percentile: control<HTMLInputElement>('calibration-percentile').valueAsNumber,
      allowDecrease: control<HTMLInputElement>('calibration-decrease').checked,
    });
    renderActuals(target);
    message('已完成校正試算。');
  });
});

function renderActuals(target: DispatchTarget) {
  const version = versions.get(target.plan);
  const data = actualReports.get(target.plan);
  const input = control<HTMLInputElement>('actuals-file');
  const selector = control<HTMLSelectElement>('actuals-run');
  const versionLabel = control('actuals-version');
  versionLabel.classList.add('actuals-version');
  versionLabel.textContent = version ? target.label + ' · 版本 ' + version.id.slice(0, 12) : target.label + ' · 請先開啟交付檔或版本 JSON。';
  versionLabel.title = version?.id ?? '';
  input.disabled = !version;
  control('actuals-run-field').hidden = !data;
  control('actuals-source').textContent = data ? data.name + ' · ' + data.report.runs.length + ' 個批次' : '';
  renderCalibration(data?.calibration, Boolean(data));
  const output = control('actuals-data');
  output.replaceChildren();
  if (!data) {
    output.append(element('p', 'empty', '匯入與已驗證版本相符的 CSV，即可核對停靠與返倉實績。'));
    return;
  }

  selector.replaceChildren(...data.report.runs.map(run => {
    const option = element('option', '', run.runId);
    option.value = run.runId;
    return option;
  }));
  selector.value = data.runId;
  const selected = data.report.runs.find(run => run.runId === data.runId)!;
  const metrics = element('dl', 'actuals-metrics');
  for (const [label, value] of [
    ['抵達晚於計畫', selected.totals.arrivalsAfterPlan], ['超過時間窗', selected.totals.lateWindows],
    ['服務超時', selected.totals.serviceOverruns], ['晚返倉', selected.totals.lateReturns],
    ['未回報停靠點', selected.totals.missingStops], ['未回報返倉', selected.totals.missingReturns],
  ] as const) {
    const item = element('div');
    item.append(element('dt', '', label), element('dd', value > 0 ? 'risk' : '', number(value)));
    metrics.append(item);
  }
  output.append(metrics);

  const clock = (time: number | null) => time === null ? '—' : seconds(time);
  const delta = (value: number | null) => value === null ? '—' : difference(value);
  function section(title: string, headers: string[], rows: string[][], empty: string) {
    const region = element('section', 'actuals-section');
    region.append(element('h3', '', title), rows.length ? table(headers, rows) : element('p', 'empty', empty));
    output.append(region);
  }
  section('停靠點實績',
    ['停靠點／託運單', '計畫 → 實際車輛', '計畫 → 實際抵達', '抵達差（秒）', '計畫 → 實際服務起訖', '服務差（秒）', '時窗逾時（秒）'],
    selected.stops.map(stop => [
      stop.stopId + (stop.shipmentId ? ' / ' + stop.shipmentId : ''),
      stop.vehicleId + ' → ' + (stop.actualVehicleId ?? '—'),
      clock(stop.plannedArrival) + ' → ' + clock(stop.actualArrival),
      delta(stop.arrivalDeltaSeconds),
      clock(stop.plannedServiceStart) + '–' + clock(stop.plannedDeparture) + ' → ' + clock(stop.actualServiceStart) + '–' + clock(stop.actualDeparture),
      delta(stop.serviceDeltaSeconds), delta(stop.windowLateSeconds),
    ]), '此版本沒有已排入停靠點。');
  section('車輛實績', ['車輛', '計畫 → 實際出車', '計畫 → 實際返倉', '返倉差（秒）', '超過返倉期限（秒）'],
    selected.routes.map(route => [
      route.vehicleId, clock(route.plannedDeparture) + ' → ' + clock(route.actualDeparture),
      clock(route.plannedReturn) + ' → ' + clock(route.actualReturn), delta(route.returnDeltaSeconds), delta(route.returnLateSeconds),
    ]), '此批次沒有路線紀錄。');
  section('路段耗時', ['車輛', '路段', '計畫耗時（秒）', '實際耗時（秒）', '耗時差（秒）'],
    selected.legs.map(leg => [leg.vehicleId, leg.fromNodeId + ' → ' + leg.toNodeId,
      number(leg.plannedSeconds), number(leg.actualSeconds), delta(leg.deltaSeconds)]),
    '此批次沒有可確認與計畫相同且時間完整的相鄰路段。');
  section('跨批次反覆偏慢路段', ['路段', '比計畫慢的批次', '可比樣本數', '最多多用（秒）'],
    data.report.repeatedSlowLegs.map(leg => [leg.fromNodeId + ' → ' + leg.toNodeId,
      leg.slowerRuns.join('、'), number(leg.samples), number(leg.maxExtraSeconds)]),
    '沒有在兩個以上批次反覆偏慢的路段。');
  if (selected.unmatched.length) {
    section('未對應到計畫的實績', ['CSV 行號', '車輛', '託運單／停靠點', '原因'],
      selected.unmatched.map(item => [String(item.line), item.vehicleId, item.shipmentId ?? item.stopId ?? '—',
        item.reason === 'unknown_stop' ? '案例無此訂單' : '訂單未排入此版本']), '');
  }
}

async function loadActualsDemo() {
  const ticket = ++generation;
  message('正在讀取實績範例…');
  try {
    const [versionFile, csvFile] = await Promise.all([fetch('/actuals-demo-version.json'), fetch('/actuals-demo.csv')]);
    if (!versionFile.ok || !csvFile.ok) throw new InputError('無法讀取實績範例。');
    const [rawVersion, csv] = await Promise.all([versionFile.json(), csvFile.text()]);
    const version = await openVersion(rawVersion);
    const report = reviewActuals(version, csv);
    if (ticket !== generation) return;
    baselineCase = { value: version.caseValue, problem: version.problem, name: '配送實績範例' };
    versions.set(version.plan, version);
    actualReports.set(version.plan, { name: 'delivery-actuals.csv', report, runId: report.runs[0].runId });
    workspaceView = 'actuals';
    applyBaseline(version.plan, '版本 ' + version.id.slice(0, 12));
    for (const id of ['base-case', 'base-plan', 'actuals-file']) control<HTMLInputElement>(id).value = '';
  } catch (error) {
    if (ticket === generation) message(error instanceof Error ? error.message : String(error), true);
  }
}

control('view-actuals').addEventListener('click', () => {
  workspaceView = 'actuals';
  renderDispatch();
});
control('actuals-demo').addEventListener('click', () => void loadActualsDemo());
control('actuals-run').addEventListener('change', event => {
  const target = deliveryTargets()[deliverySide];
  const data = target ? actualReports.get(target.plan) : undefined;
  if (!target || !data) return;
  data.runId = (event.target as HTMLSelectElement).value;
  renderActuals(target);
});
control<HTMLInputElement>('actuals-file').addEventListener('change', async event => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  const target = deliveryTargets()[deliverySide];
  const version = target ? versions.get(target.plan) : undefined;
  if (!file || !target || !version) return;
  input.value = '';
  const ticket = ++generation;
  try {
    if (file.size > actualsLimitBytes) throw new InputError('實績 CSV 超過 8 MiB 上限。');
    const csv = await file.text();
    if (ticket !== generation) return;
    const report = reviewActuals(version, csv);
    actualReports.set(target.plan, { name: file.name, report, runId: report.runs[0].runId });
    renderDispatch();
    message('已核對 ' + report.runs.length + ' 個批次的實績。');
  } catch (error) {
    if (ticket === generation) message(error instanceof Error ? error.message : String(error), true);
  }
});

function renderHistory() {
  const data = control('history-data');
  data.replaceChildren();
  const report = history?.report;
  const picker = control<HTMLSelectElement>('history-version');
  control('history-version-field').hidden = !report?.versions.length;
  control('history-open').hidden = !report?.versions.length;
  if (!report) {
    control('history-summary').textContent = '選取多份交付檔，核對前版連結與核准紀錄。';
    return;
  }
  control('history-summary').textContent = report.versions.length + ' 個版本 · ' +
    report.reviews.length + ' 筆核准紀錄 · ' + report.forks.length + ' 處分岔';
  const short = (id: string | null) => id ? id.slice(0, 12) : '—';
  const parent = { root: '起始版本', linked: '已連結', missing: '缺少前版', inconsistent: '前版資料不一致' };
  const reviewStatus = { linked: '已對應版本', missing_version: '缺少對應版本', before_version: '核准時間早於版本' };

  function section(title: string, headers: string[], rows: string[][], empty: string) {
    const region = element('section', 'actuals-section');
    region.append(element('h3', '', title), rows.length ? table(headers, rows) : element('p', 'empty', empty));
    data.append(region);
  }
  picker.replaceChildren(...report.versions.map(version => {
    const option = element('option', '', short(version.id) + ' · ' + version.source);
    option.value = version.id;
    return option;
  }));
  if (!report.versions.some(version => version.id === historySelection)) historySelection = report.versions.at(-1)?.id ?? '';
  picker.value = historySelection;

  section('版本順序', ['版本', '來源', '建立時間（UTC）', '前版', '連結狀態', '排入／未排入'],
    report.versions.map(version => [
      short(version.id), version.source, version.createdAt, short(version.previousVersionId),
      parent[version.parentStatus] + (version.recordedDiffMatches === false ? ' · 儲存差異不符' : ''),
      version.servedOrders + '／' + version.unassignedOrders,
    ]), '沒有可驗證的計畫版本。');

  const chosen = report.versions.find(version => version.id === historySelection);
  if (chosen) {
    const detail = element('section', 'actuals-section');
    detail.append(element('h3', '', '選定版本 · ' + short(chosen.id)),
      element('p', 'empty history-id', '完整版本 ID ' + chosen.id));
    data.append(detail);
    if (chosen.changes) {
      const { totalsDelta } = chosen.changes;
      const visit = (value: typeof chosen.changes.changes[number]['before']) =>
        value ? value.vehicleId + ' · 第 ' + value.sequence + ' 站 · ' + seconds(value.arrival) : '—';
      section('與前版的停靠差異', ['停靠點', '前版', '此版', '抵達差（秒）'],
        chosen.changes.changes.map(change => [change.previousStopId ? change.previousStopId + ' → ' + change.stopId : change.stopId,
          visit(change.before), visit(change.after), change.arrivalDeltaSeconds === null ? '—' : difference(change.arrivalDeltaSeconds)]),
        '前後版本的停靠安排相同。');
      detail.append(element('p', 'empty', '排入 ' + difference(totalsDelta.servedOrders) +
        ' 筆 · 行車 ' + difference(totalsDelta.travelSeconds) + ' 秒'));
    }
  }
  section('版本分岔', ['共同前版', '前版狀態', '後續版本'],
    report.forks.map(fork => [short(fork.parentId), fork.parentAvailable ? '已載入' : '缺少前版', fork.childIds.map(short).join('、')]),
    '本次載入的版本沒有分岔。');
  section('核准與拒絕', ['來源', '對應版本', '決定', '複核人', '時間（UTC）', '核對狀態', '備註'],
    report.reviews.map(review => [review.source, short(review.versionId), review.decision === 'approved' ? '核准' : '拒絕',
      review.reviewer, review.reviewedAt, reviewStatus[review.status], review.note ?? '—']), '尚無核准紀錄。');
  if (report.invalid.length || report.duplicates.length) {
    section('檔案問題', ['來源', '說明'], [
      ...report.invalid.map(item => [item.source, item.message]),
      ...report.duplicates.map(item => [item.source, '版本或紀錄 ' + short(item.id) + ' 已載入']),
    ], '');
  }
}

control('view-history').addEventListener('click', () => {
  workspaceView = 'history';
  message();
  renderDispatch();
});
control('history-version').addEventListener('change', event => {
  historySelection = (event.target as HTMLSelectElement).value;
  renderHistory();
});
control('history-open').addEventListener('click', () => {
  const item = history?.versions.get(historySelection);
  if (!item) return;
  generation++;
  const { data, source } = item;
  baselineCase = { value: data.caseValue, problem: data.problem, name: source };
  versions.set(data.plan, data);
  if (Array.isArray(data.locks) && data.locks.length) {
    lockFiles.set(data.plan, { name: '來自版本 ' + data.id.slice(0, 12), locks: data.locks });
  }
  for (const id of ['base-case', 'base-plan', 'base-archive']) control<HTMLInputElement>(id).value = '';
  workspaceView = 'dispatch';
  applyBaseline(data.plan, '版本 ' + data.id.slice(0, 12));
});
control<HTMLInputElement>('history-files').addEventListener('change', async event => {
  const input = event.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  if (!files.length) return;
  input.value = '';
  const ticket = ++generation;
  message('正在核對版本與核准紀錄…');
  try {
    const result = await inspectHistory(files.map(file => ({
      name: file.name, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()),
    })));
    if (ticket !== generation) return;
    history = result;
    historySelection = '';
    renderDispatch();
    message();
  } catch (error) {
    if (ticket === generation) message(error instanceof Error ? error.message : String(error), true);
  }
});

function renderDispatch() {
  const targets = deliveryTargets();
  if (deliverySide >= targets.length) deliverySide = 0;
  const target = targets[deliverySide];
  const showingReview = workspaceView === 'dispatch' && target !== undefined;
  control('workspace-actions').hidden = false;
  const showingHistory = workspaceView === 'history';
  control('delivery-actions').hidden = !target || showingHistory;
  control('history-view').hidden = !showingHistory;
  control<HTMLButtonElement>('view-dispatch').disabled = !target;
  control<HTMLButtonElement>('view-actuals').disabled = !target;
  control('view-history').setAttribute('aria-pressed', String(showingHistory));
  if (showingHistory) renderHistory();
  const showingActuals = workspaceView === 'actuals' && target !== undefined;
  control('actuals-view').hidden = !showingActuals;
  control('timeline-view').hidden = showingReview || showingActuals || showingHistory;
  control('dispatch-view').hidden = !showingReview;
  control('view-timeline').setAttribute('aria-pressed', String(!showingReview && !showingActuals && !showingHistory));
  control('view-actuals').setAttribute('aria-pressed', String(showingActuals));
  control('view-dispatch').setAttribute('aria-pressed', String(showingReview));
  if (lastDeliveryPlan !== target?.plan) {
    control<HTMLInputElement>('dispatch-locks').value = '';
    lastDeliveryPlan = target?.plan;
  }
  if (!target) return;

  const select = control<HTMLSelectElement>('dispatch-target');
  select.replaceChildren(...targets.map((item, index) => {
    const option = element('option', '', item.label);
    option.value = String(index);
    return option;
  }));
  select.value = String(deliverySide);
  const lockFile = lockFiles.get(target.plan);
  const report = preflight(target.current.problem, target.plan, lockFile);
  const download = control<HTMLButtonElement>('download-dispatch');
  download.disabled = downloading || report.status === 'blocked';
  download.title = report.status === 'blocked' ? '請先處理出車前複核列出的鎖定違反。' : '';
  if (showingActuals) renderActuals(target);
  if (!showingReview) return;

  control('review-target').textContent = target.label + ' · ' + report.locks.requestedGroups + ' 組鎖定';
  const indicator = control('review-state');
  indicator.className = 'badge' + (report.status === 'blocked' ? ' risk' : report.status === 'review' ? ' review' : '');
  indicator.textContent = report.status === 'blocked' ? '有阻擋項目' : report.status === 'review' ? '待複核' : '檢查通過';
  control('lock-summary').textContent = lockFile?.name ?? '尚未提供鎖定檔。';
  control('clear-locks').hidden = !lockFile;
  const results = control('review-results');
  results.replaceChildren();
  const focus = (vehicleId?: string, stopId?: string) => {
    if (vehicleId) selectRoute(deliverySide, vehicleId, stopId);
    else if (stopId) openPending(deliverySide, stopId);
  };
  const rows: [string, string, string, string?, string?][] = [];
  for (const issue of report.validation.issues) rows.push(['計畫無效', issue.path, issue.message]);
  for (const issue of report.locks.issues) {
    if (issue.code === 'unassigned') rows.push(['鎖定違反', issue.stopId, '指定 ' + issue.vehicleId + ' 承運，但尚未排入', undefined, issue.stopId]);
    else if (issue.code === 'wrong_vehicle') rows.push(['鎖定違反', issue.stopId,
      '指定 ' + issue.vehicleId + '，實際由 ' + issue.actualVehicleId + ' 承運', issue.actualVehicleId, issue.stopId]);
    else rows.push(['鎖定違反', issue.stopId, '應排在 ' + issue.previousStopId + ' 之後', issue.vehicleId, issue.stopId]);
  }
  if (report.review) {
    const unassigned = new Map(target.plan.unassigned.map(stop => [stop.stopId, stop]));
    for (const stop of report.review.unassigned) {
      const detail = unassigned.get(stop.stopId);
      rows.push(['未排入', stop.stopId, typeof detail?.message === 'string' ? detail.message : (stop.reason ?? '待確認原因'), undefined, stop.stopId]);
    }
    for (const vehicle of report.review.zeroDepartureSlackVehicles) rows.push(['零餘裕', vehicle, '出車無可用餘裕', vehicle]);
    for (const vehicle of report.review.zeroReturnSlackVehicles) rows.push(['零餘裕', vehicle, '返倉無可用餘裕', vehicle]);
    for (const stop of report.review.zeroDownstreamSlackStops) rows.push(['零餘裕', stop.stopId,
      stop.vehicleId + ' · 服務開始無可用下游餘裕', stop.vehicleId, stop.stopId]);
  }
  if (!rows.length) {
    results.append(element('p', 'empty', '沒有鎖定違反、未排入訂單或零餘裕項目。'));
    return;
  }
  const grid = table(['類型', '位置', '說明'], rows.map(([category, label, detail]) => [category, label, detail]));
  grid.querySelectorAll('tbody tr').forEach((line, index) => {
    const [, label, , vehicleId, stopId] = rows[index];
    if (!vehicleId && !stopId) return;
    const button = element('button', 'review-link', label);
    button.type = 'button';
    button.addEventListener('click', () => focus(vehicleId, stopId));
    line.children[1].replaceChildren(button);
  });
  results.append(grid);
}

function renderDelayForm() {
  const visible = Boolean(baseline) && mode.value === 'delay';
  control('quick-delay').hidden = !visible;
  if (!visible) return;
  const kind = control<HTMLSelectElement>('delay-kind').value as DelayKind;
  const target = control<HTMLSelectElement>('delay-target');
  const selected = target.value;
  const used = baseline!.routes.filter(route => route.stops.length);
  const options = kind === 'departure_delay'
    ? used.map(route => ({ id: route.vehicleId, label: route.vehicleId }))
    : used.flatMap(route => route.stops.map(stop => ({ id: stop.stopId, label: stop.stopId + ' · ' + route.vehicleId })));
  target.replaceChildren(...options.map(item => {
    const option = element('option', '', item.label);
    option.value = item.id;
    return option;
  }));
  if (options.some(item => item.id === selected)) target.value = selected;
  if (!options.length) target.append(element('option', '', '沒有可用目標'));
  target.disabled = !options.length;
  control<HTMLButtonElement>('run-delay').disabled = !options.length;
  control('delay-target-label').textContent = kind === 'departure_delay' ? '車輛' : '停靠點';
}

async function downloadDispatch() {
  const target = deliveryTargets()[deliverySide];
  if (!target || downloading) return;
  downloading = true;
  renderDispatch();
  try {
    const archive = await buildDelivery(target.current.value, target.plan, lockFiles.get(target.plan)?.locks, new Date().toISOString());
    downloadFile(archive.filename, new Blob([new Uint8Array(archive.data).buffer], { type: 'application/zip' }));
    message('已產生 ' + target.label + ' 的交付 ZIP · 版本 ' + archive.id.slice(0, 12));
  } catch (error) {
    message(error instanceof Error ? error.message : String(error), true);
  } finally {
    downloading = false;
    renderDispatch();
  }
}

function render() {
  const views = currentViews();
  const active = Boolean(baseline);
  const boards = control('boards');
  const metrics = control('metrics');
  control('sources').textContent = baselineCase
    ? baselineCase.name + (baseline ? ' · ' + baselineName : '')
    : '載入案例 JSON 和配送計畫以開始。';
  for (const id of ['base-plan', 'solve-base']) control<HTMLInputElement>(id).disabled = !baselineCase;
  mode.disabled = !active;
  metrics.replaceChildren();
  boards.replaceChildren();
  boards.classList.toggle('compare', views.length > 1);
  if (baseline) {
    for (const [label, value] of [
      ['已排入', number(baseline.totals.servedOrders) + ' 筆'],
      ['未排入', number(baseline.totals.unassignedOrders) + ' 筆'],
      ['使用車輛', number(baseline.totals.vehiclesUsed) + ' 台'],
      ['行車時間', seconds(baseline.totals.travelSeconds)],
    ]) {
      const card = element('div', 'metric');
      card.append(element('strong', '', value), element('span', '', '基準 · ' + label));
      metrics.append(card);
    }
  }
  const scale = timeScale(views);
  views.forEach((view, side) => boards.append(timeline(view, scale, side)));
  renderDetails(views);
  renderDispatch();
  renderDelayForm();

  control('compare-plan').hidden = !active || mode.value !== 'plan';
  control('compare-file').hidden = !active || mode.value === 'none' || mode.value === 'plan';
  control('variant-field').hidden = !active || !scenarioOptions.length;
  control('scenario-label').textContent = mode.value === 'delay' ? '延誤情境 JSON' : '條件試算 JSON';
  const help = control('compare-help');
  help.hidden = !active || mode.value === 'none';
  help.textContent = mode.value === 'plan'
    ? (otherCase ? '比較案例：' + otherCase.name : '未選比較案例時，使用目前基準案例。')
    : mode.value === 'scenario' ? '載入包含 scenarios 的 JSON。' : '載入包含出車延誤或服務超時的情境 JSON。';
}

function compare(next: Case, plan: Plan, name: string): Comparison {
  if (next.problem.depotId !== baselineCase!.problem.depotId) {
    throw new InputError('兩份案例必須使用相同配送中心與時間起點。');
  }
  return { view: toTimeline(next.problem, plan, name), source: { current: next, plan, label: name }, changes:
    comparePlanVersions(matchOrders(baselineCase!.problem, next.problem).orders, baseline!, plan) };
}
function applyVariant() {
  const selected = scenarioOptions[variant.selectedIndex];
  comparison = selected ? (selected.result ??= selected.load()) : undefined;
  focusSide = 0;
  focusStop = '';
  message();
  render();
}
function loadOptions(options: ScenarioOption[], index = 0) {
  scenarioOptions = options;
  variant.replaceChildren(...options.map(option => element('option', '', option.name)));
  variant.selectedIndex = index;
  applyVariant();
}
function setScenario(input: unknown) {
  if (!baselineCase || !baseline) return;
  if (mode.value === 'delay') {
    const { scenarios } = simulateDelays(baselineCase.problem, baseline, input);
    return loadOptions(scenarios.map(delay => ({
      name: delay.name,
      load: () => ({ view: toTimeline(baselineCase!.problem, baseline!, delay.name, delay), delay }),
    })));
  }
  const values = prepareDiagnosis({ ...baselineCase.value, settings: settings(baselineCase), scenarios: record(input, '$').scenarios });
  loadOptions(values.scenarios.map(scenario => ({
    name: scenario.name,
    load: () => compare({ value: scenario.caseValue, name: scenario.name, problem: scenario.problem }, solve(scenario.problem, values.settings), scenario.name),
  })));
}
function resetComparison() {
  otherCase = undefined;
  comparison = undefined;
  scenarioOptions = [];
  deliverySide = 0;
  control<HTMLInputElement>('dispatch-locks').value = '';
  focusSide = 0;
  focusStop = '';
  for (const id of ['other-case', 'other-plan', 'other-archive', 'scenario-file']) control<HTMLInputElement>(id).value = '';
}
function updateMode() {
  resetComparison();
  message();
  if (demo && baselineCase && baseline) {
    if (mode.value === 'plan') {
      const next = solve(baselineCase.problem, { algorithm: '2-opt', iterations: 30, multiRepair: { iterations: 120, removeCount: 5, seed: 42 } });
      comparison = compare(baselineCase, next, '多筆重排');
    } else if (mode.value === 'scenario') {
      setScenario({ scenarios: [
        { name: '加派備用車', type: 'add_vehicle', vehicle: { id: 'van-reserve', capacityGrams: 5000, earliestDeparture: 0, latestReturn: 5400 } },
        { name: '延長返倉班次', type: 'extend_shift', vehicleId: 'van-1', seconds: 1200 },
      ] });
    } else if (mode.value === 'delay') {
      const first = baseline.routes.find(route => route.stops.length)!;
      setScenario({ scenarios: [
        { name: '晚出車 15 分鐘', events: [{ type: 'departure_delay', vehicleId: first.vehicleId, seconds: 900 }] },
        { name: '晚出車與服務超時', events: [{ type: 'departure_delay', vehicleId: first.vehicleId, seconds: 900 },
          { type: 'service_overrun', stopId: first.stops[0].stopId, seconds: 600 }] },
      ] });
    }
  }
  render();
}
async function loadDemo() {
  const ticket = ++generation;
  message('正在讀取合成範例…');
  try {
    const response = await fetch('/demo.json');
    if (!response.ok) throw new Error('無法讀取合成範例。');
    const data: unknown = await response.json();
    if (ticket !== generation) return;
    baselineCase = parseFile(data, '24 筆合成案例');
    baseline = solve(baselineCase.problem, { algorithm: 'greedy' });
    baselineName = '貪婪插入';
    demo = true;
    workspaceView = 'timeline';
    focusVehicle = '';
    mode.value = 'none';
    for (const id of ['base-case', 'base-plan', 'base-archive']) control<HTMLInputElement>(id).value = '';
    updateMode();
  } catch (error) {
    if (ticket === generation) message(String(error), true);
  }
}

function onArchive(id: string, side: 'baseline' | 'comparison') {
  const input = control<HTMLInputElement>(id);
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    input.value = '';
    const ticket = ++generation;
    message('正在驗證 ' + file.name + '…');
    try {
      if (file.size > deliveryLimitBytes) throw new InputError('交付檔超過 32 MiB 上限。');
      const isZip = file.name.toLowerCase().endsWith('.zip') || file.type === 'application/zip';
      const version = isZip
        ? await openDelivery(new Uint8Array(await file.arrayBuffer()))
        : await openVersion(JSON.parse(await file.text()) as unknown);
      if (ticket !== generation) return;
      const name = '版本 ' + version.id.slice(0, 12);
      const current = { value: version.caseValue, problem: version.problem, name: file.name };
      const plan = version.plan;

      if (side === 'baseline') {
        baselineCase = current;
        applyBaseline(plan, name);
        for (const id of ['base-case', 'base-plan']) control<HTMLInputElement>(id).value = '';
      } else {
        if (!baseline || !baselineCase || mode.value !== 'plan') return;
        const next = compare(current, plan, name);
        otherCase = current;
        comparison = next;
        deliverySide = 1;
        for (const id of ['other-case', 'other-plan']) control<HTMLInputElement>(id).value = '';
      }
      versions.set(plan, version);
      if (Array.isArray(version.locks) && version.locks.length) {
        lockFiles.set(plan, { name: '來自 ' + name, locks: version.locks });
      }
      workspaceView = side === 'baseline' ? 'dispatch' : 'timeline';
      render();
      message('已開啟 ' + name + (isZip ? '，版本與兩份 CSV 均已核對。' : '，版本內容已核對。'));
    } catch (error) {
      if (ticket === generation) message(error instanceof Error ? error.message : String(error), true);
    }
  });
}

onArchive('base-archive', 'baseline');
onArchive('other-archive', 'comparison');
control('view-timeline').addEventListener('click', () => {
  workspaceView = 'timeline';
  renderDispatch();
});
control('view-dispatch').addEventListener('click', () => {
  workspaceView = 'dispatch';
  renderDispatch();
});
control('dispatch-target').addEventListener('change', event => {
  generation++;
  deliverySide = Number((event.target as HTMLSelectElement).value);
  control<HTMLInputElement>('dispatch-locks').value = '';
  message();
  renderDispatch();
});
onFile('dispatch-locks', (value, name) => {
  const target = deliveryTargets()[deliverySide];
  if (!target) return;
  preflight(target.current.problem, target.plan, value);
  lockFiles.set(target.plan, { name, locks: record(value, '$').locks });
  message();
  renderDispatch();
});
control('clear-locks').addEventListener('click', () => {
  generation++;
  const target = deliveryTargets()[deliverySide];
  if (target) lockFiles.delete(target.plan);
  control<HTMLInputElement>('dispatch-locks').value = '';
  message();
  renderDispatch();
});
control('download-dispatch').addEventListener('click', () => void downloadDispatch());
control('delay-kind').addEventListener('change', renderDelayForm);
control('quick-delay').addEventListener('submit', event => {
  event.preventDefault();
  operation(() => {
    if (!baseline || !baselineCase) return;
    const kind = control<HTMLSelectElement>('delay-kind').value as DelayKind;
    const target = control<HTMLSelectElement>('delay-target').value;
    const minutes = control<HTMLInputElement>('delay-minutes').valueAsNumber;
    const delay = quickDelay(baselineCase.problem, baseline, kind, target, minutes);
    const remaining = scenarioOptions.filter(option => !option.quick);
    workspaceView = 'timeline';
    loadOptions([...remaining, {
      name: delay.name, quick: true,
      load: () => ({ view: toTimeline(baselineCase!.problem, baseline!, delay.name, delay), delay }),
    }], remaining.length);
  });
});
control('demo').addEventListener('click', () => void loadDemo());
mode.addEventListener('change', () => {
  generation++;
  operation(updateMode);
});
variant.addEventListener('change', () => operation(applyVariant));
onFile('base-case', (value, name) => {
  baselineCase = parseFile(value, name);
  baseline = undefined;
  demo = false;
  control<HTMLInputElement>('base-plan').value = '';
  message('已載入案例。請載入計畫或從案例產生計畫。');
  mode.value = 'none';
  resetComparison();
  render();
});
function applyBaseline(plan: Plan, name: string) {
  baseline = plan;
  baselineName = name;
  demo = false;
  focusVehicle = '';
  mode.value = 'none';
  updateMode();
}
onFile('base-plan', (value, name) => applyBaseline(readValidatedPlan(baselineCase!.problem, value), name));
control('solve-base').addEventListener('click', () => operation(() => {
  if (baselineCase) applyBaseline(solve(baselineCase.problem, settings(baselineCase)), '案例求解結果');
}));
onFile('other-case', (value, name) => {
  otherCase = parseFile(value, name);
  comparison = undefined;
  control<HTMLInputElement>('other-plan').value = '';
  render();
  message('已載入比較案例。請載入對應的比較計畫。');
});
onFile('other-plan', (value, name) => {
  const next = otherCase ?? baselineCase!;
  comparison = compare(next, readValidatedPlan(next.problem, value), name);
  message();
  render();
});
onFile('scenario-file', value => setScenario(value));
renderDispatch();
void loadDemo();
