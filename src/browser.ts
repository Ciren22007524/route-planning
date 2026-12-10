import { timeScale, toTimeline, type Plan, type Timeline } from './browser-model.js';
import { simulateDelays } from './delay.js';
import { prepareDiagnosis } from './diagnose.js';
import { comparePlanVersions } from './diff.js';
import { InputError, parseProblem, parseSettings, record, type Problem } from './input.js';
import { matchOrders } from './revise.js';
import { solve } from './solve.js';
import { readValidatedPlan } from './validate.js';

type Mode = 'none' | 'plan' | 'scenario' | 'delay';
type Case = { value: Record<string, unknown>; problem: Problem; name: string };
type Comparison = { view: Timeline; changes?: ReturnType<typeof comparePlanVersions>; delay?: ReturnType<typeof simulateDelays>['scenarios'][number] };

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
let scenarioOptions: { name: string; load: () => Comparison }[] = [];
let demo = false;
let focusVehicle = '';
let focusStop = '';
let focusSide = 0;
let generation = 0;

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

  const pending = views.flatMap(view => view.unassigned.map(stop => [
    view.label, stop.stopId, stop.shipmentId ?? '—', typeof stop.message === 'string' ? stop.message : (stop.reason ?? '—'),
  ]));
  const omissions = mount('未排入訂單', '未排入訂單', pending.length ? pending.length + ' 筆' : undefined).panel;
  omissions.append(pending.length ? table(['計畫', '停靠點', '託運單', '原因'], pending) :
    element('p', 'empty', '所有訂單均已排入。'));
  output.append(omissions);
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
  return { view: toTimeline(next.problem, plan, name), changes:
    comparePlanVersions(matchOrders(baselineCase!.problem, next.problem).orders, baseline!, plan) };
}
function applyVariant() {
  const selected = scenarioOptions[variant.selectedIndex];
  comparison = selected?.load();
  focusSide = 0;
  focusStop = '';
  message();
  render();
}
function loadOptions(options: { name: string; load: () => Comparison }[]) {
  scenarioOptions = options;
  variant.replaceChildren(...options.map(option => element('option', '', option.name)));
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
    load: () => compare({ ...baselineCase!, problem: scenario.problem }, solve(scenario.problem, values.settings), scenario.name),
  })));
}
function resetComparison() {
  otherCase = undefined;
  comparison = undefined;
  scenarioOptions = [];
  focusSide = 0;
  focusStop = '';
  for (const id of ['other-case', 'other-plan', 'scenario-file']) control<HTMLInputElement>(id).value = '';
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
    focusVehicle = '';
    mode.value = 'none';
    for (const id of ['base-case', 'base-plan']) control<HTMLInputElement>(id).value = '';
    updateMode();
  } catch (error) {
    if (ticket === generation) message(String(error), true);
  }
}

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
void loadDemo();
