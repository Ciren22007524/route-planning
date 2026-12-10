import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import { parseCase } from '../dist/input.js';
import { solve } from '../dist/solve.js';

function json(path) {
  return JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
}

test('draft 2020-12 schemas validate committed examples and generated plans', () => {
  const validator = new Ajv2020({ allErrors: true });
  for (const name of ['case', 'plan', 'batch-options', 'validation', 'route-locks', 'delay-scenarios']) {
    validator.addSchema(json('schemas/' + name + '.schema.json'), name);
  }
  function check(name, value) {
    assert.ok(validator.validate(name, value), validator.errorsText());
  }
  for (const path of ['cases/small.json', 'cases/large.json', 'examples/logistics-case.json', 'examples/diagnose-case.json', 'examples/revision-next.json', 'examples/eligible-case.json']) {
    check('case', json(path));
  }
  for (const path of ['cases/batch.json', 'cases/batch-120.json']) check('batch-options', json(path));
  check('plan', json('examples/logistics-plan.json'));
  const eligible = parseCase(json('examples/eligible-case.json'));
  check('plan', JSON.parse(JSON.stringify(solve(eligible.problem, eligible.settings))));
  check('route-locks', json('examples/route-locks.json'));
  check('route-locks', json('examples/revision-locks.json'));
  check('route-locks', { locks: [] });
  check('delay-scenarios', json('examples/dispatch-delays.json'));
  check('validation', { valid: true, issues: [] });
  check('validation', { valid: false, issues: [{ path: '$.routes', message: 'missing vehicle' }] });
  const input = json('cases/large.json');
  const { problem, settings } = parseCase({ ...input, settings: input.comparison.at(-1) });
  check('plan', JSON.parse(JSON.stringify(solve(problem, settings))));
  input.settings.multiRepair = { iterations: 1, removeCount: 1, seed: 10 };
  assert.equal(validator.validate('case', input), false);
});
