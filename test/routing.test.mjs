import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, observed } from '../examples/scenario.mjs';
import { fixture } from './fixture.mjs';

const north = { site: 'north', channel: 'starter' };
const south = { site: 'south', channel: 'starter' };

test('route requires both station receipt and center handover before a delivery takes effect', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  const arrival = f.record('north', 1, 5);
  assert.equal(arrival.status, 'handover_pending');
  assert.equal(arrival.applied[0].status, 'handover_pending');
  assert.equal(arrival.applied[0].transfer.route, 'route-north');
  assert.equal(arrival.applied[0].transfer.required, true);
  assert.equal(f.query('station', north, 5).status, 'awaiting_handover_proof');
  assert.equal(f.query('receipt', { ...north, sequence: 1 }, 5).status, 'handover_pending');
  const proof = f.handover('route-north', 6, 1, 'north', 1);
  assert.equal(proof.status, 'stored');
  assert.equal(proof.settled.length, 1);
  assert.equal(proof.settled[0].sequence, 1);
  assert.equal(proof.settled[0].status, 'confirmed');
  assert.equal(proof.settled[0].digest, f.query('release', { release: 'primer-one' }, 6).digest);
  assert.equal(proof.settled[0].transfer.complete, true);
  assert.equal(proof.settled[0].transfer.center, 'center-east');
  assert.equal(proof.settled[0].transfer.revision, 1);
  assert.equal(proof.settled[0].transfer.digest, proof.digest);
  assert.equal(f.query('station', north, 6).status, 'ready');
  const route = f.query('route', { route: 'route-north' }, 6);
  assert.equal(route.center, 'center-east');
  assert.equal(route.handovers.length, 1);
  assert.equal(route.handovers[0].digest, proof.digest);
  const retry = f.handover('route-north', 6, 1, 'north', 1, 'primer-one', 7, 'repeat');
  assert.equal(retry.status, 'duplicate');
  assert.throws(() => f.register.operation('conflicting', at(8),
    f.signed('center-east', 'handover', 7, {
      route: 'route-north', revision: 1, site: 'north', release: 'primer-one', sequence: 1 })),
  { code: 'handover_conflict' });
  assert.equal(f.register.audit().through, 7);
});

test('a delivered receipt is re-evaluated once its center handover arrives', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  const late = f.record('north', 2, 8, 9);
  assert.equal(late.status, 'awaiting_prior_receipt');
  assert.equal(f.query('station', north, 9).through, 0);
  f.record('north', 1, 7, 10);
  const drained = f.query('station', north, 10);
  assert.equal(drained.status, 'awaiting_handover_proof');
  assert.equal(drained.through, 1);
  assert.deepEqual(drained.missing, []);
  assert.equal(f.query('receipt', { ...north, sequence: 1 }, 10).status, 'handover_pending');
  assert.equal(f.query('receipt', { ...north, sequence: 2 }, 10).status, 'awaiting_prior_receipt');
  const settled = f.handover('route-north', 7, 1, 'north', 1, 'primer-one', 11);
  assert.deepEqual(settled.settled.map((row) => row.sequence), [1, 2]);
  assert.deepEqual(settled.settled.map((row) => row.status), ['confirmed', 'handover_pending']);
  assert.equal(f.query('station', north, 11).status, 'awaiting_handover_proof');
  assert.equal(f.query('receipt', { ...north, sequence: 2 }, 11).status, 'handover_pending');
  f.handover('route-north', 8, 1, 'north', 2, 'primer-one', 11);
  assert.equal(f.query('station', north, 11).status, 'ready');
  const history = f.query('delivery-history', north, 11);
  assert.deepEqual(history.items.map((row) => row.status), ['confirmed', 'confirmed']);
});

test('a later receipt cannot cross a delivery still waiting for transfer material', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  f.record('north', 1, 5);
  assert.throws(() => f.record('north', 2, 6), { code: 'delivery_chain' });
  assert.equal(f.query('receipt', { ...north, sequence: 2 }, 6).status, 'not_received');
  assert.equal(f.query('station', north, 6).through, 1);
  assert.equal(f.register.audit().through, 5);
  f.handover('route-north', 6, 1, 'north', 1);
  const next = f.record('north', 2, 6, 7);
  assert.deepEqual(next.applied.map((row) => row.sequence), [2]);
  assert.deepEqual(next.applied.map((row) => row.status), ['handover_pending']);
  assert.equal(f.query('station', north, 7).status, 'awaiting_handover_proof');
});

test('another station of the same version may still sign directly', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  f.record('north', 1, 5);
  f.record('south', 1, 6);
  assert.equal(f.query('station', south, 6).status, 'ready');
  assert.equal(f.query('station', south, 6).route, null);
  assert.equal(f.query('receipt', { ...south, sequence: 1 }, 6).outcome.transfer, null);
  assert.equal(f.query('station', north, 6).status, 'awaiting_handover_proof');
  assert.throws(() => f.query('route', { ...south, release: 'primer-one' }, 6),
    { code: 'unknown_route' });
});

test('a replaced center still owns handovers it completed while approved; pending ones need the new center', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  f.handover('route-north', 7, 1, 'north', 1, 'primer-one', 7);
  f.reassign('route-north', 8, 2, 'center-west');
  assert.equal(f.query('route', { route: 'route-north' }, 8).revision, 2);
  assert.equal(f.query('route', { route: 'route-north' }, 8).center, 'center-west');
  assert.equal(f.query('route', { route: 'route-north' }, 8).handovers[0].center, 'center-east');
  f.record('north', 1, 5, 9);
  assert.equal(f.query('station', north, 9).status, 'ready');
  const finalized = f.handover('route-north', 7, 1, 'north', 1, 'primer-one', 10, 'repeat');
  assert.equal(finalized.status, 'duplicate');
  f.record('north', 2, 6, 10);
  assert.equal(f.query('station', north, 10).status, 'awaiting_handover_proof');
  assert.throws(() => f.handover('route-north', 11, 1, 'north', 2), { code: 'handover_revision' });
  assert.throws(() => f.register.operation('old-center-new-stamp', at(12),
    f.signed('center-east', 'handover', 12, {
      route: 'route-north', revision: 2, site: 'north', release: 'primer-one', sequence: 2 })),
  { code: 'handover_signer' });
  f.handover('route-north', 12, 2, 'north', 2);
  assert.equal(f.query('station', north, 12).status, 'ready');
  const reopened = f.register.history(9);
  assert.equal(reopened.state.routes['route-north'].revisions.length, 2);
  assert.equal(reopened.state.routes['route-north'].handovers['primer-one/north/1'].center, 'center-east');
});

test('center assignment cannot cover a site the center is not approved for', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  assert.throws(() => f.route('route-south', 4, 'south', 'primer-one', 'northguard'),
    { code: 'center_scope' });
  f.route('route-north', 4, 'north');
  assert.throws(() => f.route('route-north', 5, 'north', 'primer-one', 'center-east', 'starter', 'again'),
    { code: 'route_exists' });
  assert.throws(() => f.route('duplicate-target', 5, 'north'), { code: 'route_duplicate' });
  assert.throws(() => f.reassign('route-north', 6, 3, 'center-west'), { code: 'route_revision_gap' });
  assert.throws(() => f.reassign('unknown', 6, 2, 'center-west'), { code: 'unknown_route' });
  assert.throws(() => f.handover('route-north', 6, 1, 'south', 1), { code: 'handover_target' });
  assert.throws(() => f.register.operation('borrowed', at(6),
    f.signed('southkey', 'receipt', 5, observed('north', 1, 'primer-one'))),
  { code: 'key_site_scope' });
});

test('center material may arrive first and is retained until the station signs', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  const proof = f.register.operation('handover-first', at(5),
    f.signed('center-east', 'handover', 5, {
      route: 'route-north', revision: 1, site: 'north', release: 'primer-one', sequence: 1 }));
  assert.equal(proof.status, 'stored');
  assert.deepEqual(proof.settled, []);
  const arrived = f.record('north', 1, 7, 8);
  assert.equal(arrived.status, 'confirmed');
  assert.equal(arrived.applied[0].transfer.complete, true);
  assert.equal(arrived.applied[0].transfer.digest, proof.digest);
  assert.equal(f.query('station', north, 8).status, 'ready');
  const borrowed = f.register.operation('south-borrow', at(8),
    f.signed('southkey', 'receipt', 7, observed('south', 1, 'primer-one')));
  assert.equal(borrowed.status, 'confirmed');
  assert.equal(f.query('receipt', { ...south, sequence: 1 }, 8).outcome.transfer, null);
});

test('an uncoded delivery remains direct and is unaffected by an unrelated route', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  f.record('south', 1, 5);
  assert.equal(f.query('station', south, 5).status, 'ready');
  assert.equal(f.query('station', south, 5).route, null);
  const routed = f.record('north', 1, 5);
  assert.equal(routed.status, 'handover_pending');
  assert.equal(f.query('fleet', { channel: 'starter' }, 5).counts.awaiting_handover_proof, 1);
  assert.equal(f.query('fleet', { channel: 'starter' }, 5).counts.ready, 1);
});

test('coverage and history treat a pending transfer as unresolved, not installed', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  f.record('north', 1, 5);
  const gap = f.query('coverage', { ...north, start: 1, end: 1 }, 5);
  assert.equal(gap.status, 'incomplete');
  assert.equal(gap.totals.pending, 1);
  assert.equal(gap.totals.installed, 0);
  assert.equal(gap.examples[0].outcome.status, 'handover_pending');
  const pending = f.query('delivery-history', { ...north, result: 'handover_pending' }, 5);
  assert.equal(pending.matched, 1);
  f.handover('route-north', 6, 1, 'north', 1);
  const settled = f.query('coverage', { ...north, start: 1, end: 1 }, 6);
  assert.equal(settled.status, 'covered');
  assert.equal(settled.totals.installed, 1);
  assert.equal(settled.totals.pending, 0);
});

test('center material keeps the receipt it was lodged against for later review', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.route('route-north', 4, 'north');
  const early = f.register.operation('handover-before', at(5),
    f.signed('center-east', 'handover', 5, {
      route: 'route-north', revision: 1, site: 'north', release: 'primer-one', sequence: 1 }));
  assert.equal(early.matchedReceipt, false);
  const arrival = f.record('north', 1, 6, 8);
  assert.equal(arrival.status, 'confirmed');
  const route = f.query('route', { route: 'route-north' }, 8);
  assert.equal(route.handovers[0].receipt, null);
  assert.equal(route.handovers[0].center, 'center-east');
  const late = f.register.operation('handover-after', at(9),
    f.signed('center-east', 'handover', 9, {
      route: 'route-north', revision: 1, site: 'north', release: 'primer-one', sequence: 2 }));
  assert.equal(late.matchedReceipt, false);
});
