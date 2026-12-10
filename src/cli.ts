#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { InputError, parseCase, parseComparison, parseProblem } from './input.js';
import { benchmark, solve } from './solve.js';
import { batch, generate } from './batch.js';
import { validatePlan } from './validate.js';

const usage = 'Usage: route-planning solve <case.json|->\n' +
  '       route-planning benchmark <case.json|->\n' +
  '       route-planning validate <case.json|-> <plan.json|->\n' +
  '       route-planning generate <options.json|->\n' +
  '       route-planning batch <options.json|->';

function readJson(file: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(file === '-' ? 0 : file, 'utf8');
  } catch (error) {
    throw new InputError(file + ': ' + (error as Error).message);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new InputError(file + ': invalid JSON: ' + (error as Error).message);
  }
}

function writeJson(value: unknown) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function main(args: string[]): void {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    process.stdout.write(usage + '\n');
    return;
  }
  const [command, file, planFile] = args;
  if (command === 'validate' && args.length === 3 && (file !== '-' || planFile !== '-')) {
    const report = validatePlan(parseProblem(readJson(file)), readJson(planFile));
    writeJson(report);
    if (!report.valid) process.exitCode = 1;
    return;
  }
  if (args.length !== 2 || !['solve', 'benchmark', 'generate', 'batch'].includes(command)) throw new InputError(usage);
  const input = readJson(file);
  if (command === 'generate' || command === 'batch') {
    writeJson(command === 'generate' ? generate(input) : batch(input));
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
  main(process.argv.slice(2));
} catch (error) {
  if (error instanceof InputError) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  } else {
    throw error;
  }
}
