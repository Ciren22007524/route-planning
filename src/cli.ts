#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { InputError, parseCase, parseComparison, parseProblem } from './input.js';
import { benchmark, solve } from './solve.js';
import { batch, generate } from './batch.js';
import { diagnose } from './diagnose.js';
import { exportCsv } from './csv.js';
import { planLogistics } from './logistics.js';
import { diffPlans } from './diff.js';
import { replan } from './replan.js';
import { revise } from './revise.js';
import { reportSlack } from './slack.js';
import { preflight } from './preflight.js';
import { simulateDelays } from './delay.js';
import { recordVersion, recordReview, readVersion, verifyRecords } from './records.js';
import { calibrate } from './calibrate.js';
import { reviewActuals } from './actuals.js';
import { inspectHistory } from './history.js';
import { validatePlan } from './validate.js';

const usage = 'Usage: route-planning solve <case.json|->\n' +
  '       route-planning benchmark <case.json|->\n' +
  '       route-planning validate <case.json|-> <plan.json|->\n' +
  '       route-planning generate <options.json|->\n' +
  '       route-planning batch <options.json|->\n' +
  '       route-planning diagnose <case.json|->\n' +
  '       route-planning csv <case.json|-> <plan.json|-> <assigned|unassigned>\n' +
  '       route-planning logistics-draft <snapshot.json|->\n' +
  '       route-planning diff <case.json|-> <before.json|-> <after.json|->\n' +
  '       route-planning replan <case.json|-> <reference.json|-> <locks.json|->\n' +
  '       route-planning revise <previous-case.json|-> <next-case.json|-> <reference.json|-> <locks.json|->\n' +
  '       route-planning slack <case.json|-> <plan.json|->\n' +
  '       route-planning preflight <case.json|-> <plan.json|-> [locks.json|->]\n' +
  '       route-planning simulate-delays <case.json|-> <plan.json|-> <scenarios.json|->\n' +
  '       route-planning record-version <case.json|-> <plan.json|-> <metadata.json|-> [parent-version.json|->]\n' +
  '       route-planning record-review <version.json|-> <review-input.json|->\n' +
  '       route-planning verify-record <version.json|-> [review-record.json|->]\n' +
  '       route-planning actuals <version.json|-> <actuals.csv|->\n' +
  '       route-planning calibrate <version.json|-> <actuals.csv|-> [options.json|->]\n' +
  '       route-planning history <delivery.zip|version.json|review.json> ...';

function readText(file: string): string {
  let raw: string;
  try {
    raw = readFileSync(file === '-' ? 0 : file, 'utf8');
  } catch (error) {
    throw new InputError(file + ': ' + (error as Error).message);
  }
  return raw;
}

function readJson(file: string): unknown {
  const raw = readText(file);
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new InputError(file + ': invalid JSON: ' + (error as Error).message);
  }
}

function writeJson(value: unknown) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    process.stdout.write(usage + '\n');
    return;
  }
  const [command, file, planFile, mode, locksFile] = args;
  if (command === 'history') {
    const { report } = await inspectHistory(args.slice(1).map(name => {
      try {
        return { name, size: statSync(name).size, read: () => readFile(name) };
      } catch (error) {
        return { name, size: 0, read: () => Promise.reject(error) };
      }
    }));
    writeJson(report);
    if (report.invalid.length) process.exitCode = 1;
    return;
  }
  if (command === 'calibrate' && (args.length === 3 || args.length === 4) &&
      args.filter(arg => arg === '-').length <= 1) {
    const version = readVersion(readJson(file));
    writeJson(calibrate(version, reviewActuals(version, readText(planFile)), mode === undefined ? undefined : readJson(mode)));
    return;
  }
  if (command === 'actuals' && args.length === 3 && (file !== '-' || planFile !== '-')) {
    writeJson(reviewActuals(readVersion(readJson(file)), readText(planFile)));
    return;
  }
  if (command === 'record-version' && (args.length === 4 || args.length === 5) &&
      args.filter(arg => arg === '-').length <= 1) {
    writeJson(recordVersion(readJson(file), readJson(planFile), readJson(mode),
      locksFile === undefined ? undefined : readJson(locksFile)));
    return;
  }
  if (command === 'record-review' && args.length === 3 && args.filter(arg => arg === '-').length <= 1) {
    writeJson(recordReview(readJson(file), readJson(planFile)));
    return;
  }
  if (command === 'verify-record' && (args.length === 2 || args.length === 3) &&
      args.filter(arg => arg === '-').length <= 1) {
    writeJson(verifyRecords(readJson(file), planFile === undefined ? undefined : readJson(planFile)));
    return;
  }
  if (command === 'revise' && args.length === 5 && args.filter(arg => arg === '-').length <= 1) {
    const previous = parseProblem(readJson(file));
    const { problem, settings } = parseCase(readJson(planFile));
    writeJson(revise(previous, problem, settings, readJson(mode), readJson(locksFile)));
    return;
  }
  if (command === 'preflight' && (args.length === 3 || args.length === 4) &&
      args.filter(arg => arg === '-').length <= 1) {
    const problem = parseProblem(readJson(file));
    const report = preflight(problem, readJson(planFile), mode === undefined ? undefined : readJson(mode));
    writeJson(report);
    if (report.status === 'blocked') process.exitCode = 1;
    return;
  }
  if (command === 'simulate-delays' && args.length === 4 && args.filter(arg => arg === '-').length <= 1) {
    writeJson(simulateDelays(parseProblem(readJson(file)), readJson(planFile), readJson(mode)));
    return;
  }
  if (command === 'slack' && args.length === 3 && (file !== '-' || planFile !== '-')) {
    writeJson(reportSlack(parseProblem(readJson(file)), readJson(planFile)));
    return;
  }
  if (command === 'diff' && args.length === 4 && args.filter(arg => arg === '-').length <= 1) {
    writeJson(diffPlans(parseProblem(readJson(file)), readJson(planFile), readJson(mode)));
    return;
  }
  if (command === 'replan' && args.length === 4 && args.filter(arg => arg === '-').length <= 1) {
    const { problem, settings } = parseCase(readJson(file));
    writeJson(replan(problem, settings, readJson(planFile), readJson(mode)));
    return;
  }
  if (command === 'csv' && args.length === 4 && (file !== '-' || planFile !== '-') &&
      (mode === 'assigned' || mode === 'unassigned')) {
    const problem = parseProblem(readJson(file));
    process.stdout.write(exportCsv(problem, readJson(planFile), mode));
    return;
  }
  if (command === 'validate' && args.length === 3 && (file !== '-' || planFile !== '-')) {
    const report = validatePlan(parseProblem(readJson(file)), readJson(planFile));
    writeJson(report);
    if (!report.valid) process.exitCode = 1;
    return;
  }
  if (args.length !== 2 || !['solve', 'benchmark', 'generate', 'batch', 'diagnose', 'logistics-draft'].includes(command)) throw new InputError(usage);
  const input = readJson(file);
  if (command === 'generate' || command === 'batch') {
    writeJson(command === 'generate' ? generate(input) : batch(input));
    return;
  }
  if (command === 'diagnose') {
    writeJson(diagnose(input));
    return;
  }
  if (command === 'logistics-draft') {
    writeJson(planLogistics(input));
    return;
  }
  if (command === 'solve') {
    const { problem, settings } = parseCase(input);
    writeJson(solve(problem, settings));
    return;
  }
  const problem = parseProblem(input);
  writeJson(benchmark(problem, parseComparison((input as Record<string, unknown>).comparison)));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof InputError) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  } else {
    throw error;
  }
}
