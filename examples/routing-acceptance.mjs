import assert from 'assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { at, draft, observed, scenario, withFolder } from './scenario.mjs';

const entry = fileURLToPath(new URL('../bin/lesson-receipts.mjs', import.meta.url));

withFolder((folder) => {
  const { signed, roster } = scenario();
  const db = join(folder, 'routing.sqlite');
  function invoke(args, input) {
    const child = spawnSync(process.execPath, [entry, ...args],
      { input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  const operation = (verb, request, minute, input) => invoke([db, verb, request, at(minute), '-'], input);
  const submission = (request, received, key, kind, captured, body) =>
    operation('submit', request, received, signed(key, kind, captured, body));
  const current = (site, minute) => invoke([db, 'query', 'station', at(minute), '-'],
    { site, channel: 'starter' });

  operation('init', 'initialize', 0, roster);
  const proposed = submission('proposal', 1, 'writer', 'proposal', 1, draft());
  submission('approval', 2, 'reviewer', 'approval', 2,
    { release: 'primer-one', digest: proposed.digest, starts: at(3) });

  // Register the route for north only; south of the same version remains direct.
  submission('route', 4, 'supervisor', 'route', 4,
    { route: 'north-line', channel: 'starter', release: 'primer-one', site: 'north', center: 'center-east' });
  const northArrival = submission('north-1', 6, 'northkey', 'receipt', 5, observed('north', 1, 'primer-one'));
  assert.equal(northArrival.status, 'handover_pending');
  assert.equal(current('north', 6).status, 'awaiting_handover_proof');
  const southArrival = submission('south-1', 7, 'southkey', 'receipt', 6, observed('south', 1, 'primer-one'));
  assert.equal(southArrival.status, 'confirmed');
  assert.equal(current('south', 7).status, 'ready');

  // A later station receipt cannot pass the delivery still awaiting its center material.
  const blocked = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    entry, db, 'submit', 'north-2-early', at(9), '-'], {
    input: JSON.stringify(signed('northkey', 'receipt', 8,
      observed('north', 2, 'primer-one'))),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(blocked.stderr).code, 'delivery_chain');
  assert.equal(invoke([db, 'query', 'receipt', at(9), '-'],
    { site: 'north', channel: 'starter', sequence: 2 }).status, 'not_received');

  // The first handover arrives after the station proof; then the route is reassigned.
  const first = submission('handover-1', 8, 'center-east', 'handover', 7,
    { route: 'north-line', revision: 1, site: 'north', release: 'primer-one', sequence: 1 });
  assert.equal(first.status, 'stored');
  assert.deepEqual(first.settled.map((row) => row.sequence), [1]);
  assert.equal(current('north', 8).status, 'ready');

  submission('route-change', 10, 'supervisor', 'route-reassign', 10,
    { route: 'north-line', revision: 2, center: 'center-west', reason: '原中心撤并，改由邻镇中心转交' });
  const routed = invoke([db, 'query', 'route', at(10), '-'], { route: 'north-line' });
  assert.equal(routed.revision, 2);
  assert.equal(routed.center, 'center-west');
  assert.equal(routed.handovers[0].center, 'center-east');

  // Sequence 2 arrived while the route was pending; only the new center may close it.
  const delayed = submission('north-2', 11, 'northkey', 'receipt', 10,
    observed('north', 2, 'primer-one'));
  assert.equal(delayed.status, 'handover_pending');
  const retired = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    entry, db, 'submit', 'handover-old', at(12), '-'], {
    input: JSON.stringify(signed('center-east', 'handover', 11,
      { route: 'north-line', revision: 2, site: 'north', release: 'primer-one', sequence: 2 })),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(retired.stderr).code, 'handover_signer');
  const second = submission('handover-2', 12, 'center-west', 'handover', 11,
    { route: 'north-line', revision: 2, site: 'north', release: 'primer-one', sequence: 2 });
  assert.equal(second.status, 'stored');
  assert.equal(current('north', 12).status, 'ready');

  const receipt = invoke([db, 'query', 'receipt', at(12), '-'],
    { site: 'north', channel: 'starter', sequence: 2 });
  assert.equal(receipt.status, 'confirmed');
  assert.equal(receipt.outcome.transfer.center, 'center-west');
  const south = invoke([db, 'query', 'receipt', at(12), '-'],
    { site: 'south', channel: 'starter', sequence: 1 });
  assert.equal(south.outcome.transfer, null);

  const audit = invoke([db, 'audit']);
  assert.equal(audit.projection, 'verified');
  const journal = invoke([db, 'journal', '0', '200']);
  const originals = journal.items.filter((item) =>
    ['receipt', 'handover', 'route', 'route-reassign'].includes(item.kind));
  assert.ok(originals.length >= 7);
  const arrivalPosition = journal.items.find((item) => item.request === 'north-1').position;
  const historical = invoke([db, 'as-known', String(arrivalPosition), 'station', at(6), '-'],
    { site: 'north', channel: 'starter' });
  assert.equal(historical.result.status, 'awaiting_handover_proof');
  assert.equal(historical.result.last.sequence, 1);

  console.log(JSON.stringify({
    arrival: northArrival.status,
    direct: southArrival.status,
    firstSettled: first.settled.length,
    revision: routed.revision,
    oldCenter: JSON.parse(retired.stderr).code,
    final: current('north', 12).status,
    historical: historical.result.status,
    verified: audit.through,
  }));
});
