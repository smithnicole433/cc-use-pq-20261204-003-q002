import { authenticate, keyAt, siteChannel } from '../domain/roster.mjs';
import { compareInventory } from '../domain/protocol.mjs';
import { activeRelease, releaseState, targetedRelease } from './catalog.mjs';
import { deliveryKey, routeFor, routeGate } from './routing.mjs';
import { day, hash, own, requireThat, scopeKey } from '../domain/values.mjs';

const receiveDelay = 14 * day;
const allowedAhead = 128;

export function laneFor(state, site, channel) {
  const key = scopeKey(site, channel);
  return own(state.lanes, key) ?? {
    site, channel, through: 0, latest: null, highest: 0, frames: {},
  };
}

function frameAt(lane, sequence) {
  return own(lane.frames, sequence);
}

function checkOrder(lane, sequence, observed) {
  for (let candidate = sequence - 1; candidate >= Math.max(lane.through, 1); candidate--) {
    const earlier = frameAt(lane, candidate);
    if (earlier) {
      requireThat(earlier.observed <= observed, 'receipt_order', '观察时刻早于前一回执');
      break;
    }
  }
  for (let candidate = sequence + 1; candidate <= lane.highest; candidate++) {
    const later = frameAt(lane, candidate);
    if (later) {
      requireThat(observed <= later.observed, 'receipt_order', '观察时刻晚于后一回执');
      break;
    }
  }
}

function decide(state, lane, current) {
  const { release: id, state: action } = current.body;
  const release = targetedRelease(state, id, lane.site, lane.channel);
  const previous = lane.latest;
  if (action === 'removed') {
    if (previous?.release === id && previous.action === 'installed') {
      return { status: 'removed', previous: previous.sequence };
    }
    return { status: 'removal_unmatched', previous: previous?.sequence ?? null };
  }
  const published = activeRelease(state, lane.site, lane.channel, current.observed);
  const publication = releaseState(state, release.approval ? release : null, current.observed);
  if (published?.release !== id || publication !== 'published') {
    return { status: 'release_unavailable', publication, expected: published?.release ?? null };
  }
  const difference = compareInventory(release.files, current.body.files);
  if (Object.values(difference).some((items) => items.length)) {
    return { status: 'inventory_mismatch', difference };
  }
  const transfer = routeGate(state, release, lane.site, current.body.sequence);
  if (transfer && !transfer.complete) {
    return { status: 'handover_pending', transfer };
  }
  return { status: 'confirmed', digest: release.digest, transfer };
}

function apply(state, lane, frame, received) {
  const outcome = decide(state, lane, frame);
  frame.appliedAt = received;
  frame.outcome = outcome;
  lane.through = frame.body.sequence;
  lane.latest = {
    sequence: frame.body.sequence, observed: frame.observed, key: frame.key,
    status: outcome.status, release: frame.body.release, action: frame.body.state,
  };
  return { sequence: frame.body.sequence, ...outcome };
}

export function acceptReceipt(state, material, received) {
  const body = material.body;
  siteChannel(state, body.site, body.channel);
  targetedRelease(state, body.release, body.site, body.channel);
  const lane = laneFor(state, body.site, body.channel);
  const digest = hash(material.original);
  const former = frameAt(lane, body.sequence);
  if (former) {
    requireThat(former.digest === digest, 'sequence_conflict', '原回执的同序号内容不同');
    return { status: 'duplicate', through: lane.through, sequence: body.sequence, applied: [] };
  }
  const signer = authenticate(state, material, 'station', body.channel, [body.site], received, receiveDelay);
  requireThat(body.sequence > lane.through && body.sequence <= lane.through + allowedAhead,
    'sequence_window', '回执超过待补录窗口');
  requireThat(!hasPendingHandover(state, body.release, body.site, body.channel),
    'delivery_chain', '连续回执不能越过尚待转交材料的交付');
  checkOrder(lane, body.sequence, material.time);
  const frame = { body, observed: material.time, received, key: signer.id, digest, appliedAt: null, outcome: null };
  lane.frames[body.sequence] = frame;
  lane.highest = Math.max(lane.highest, body.sequence);
  state.lanes[scopeKey(body.site, body.channel)] = lane;
  const applied = body.sequence === lane.through + 1 ? drain(state, lane, received) : [];
  return {
    sequence: body.sequence,
    status: frame.outcome?.status ?? 'awaiting_prior_receipt',
    through: lane.through, applied,
  };
}

// Apply contiguous receipts from the lane floor. A delivery whose transfer material
// is still missing is itself applied, but later receipts cannot pass it.
function drain(state, lane, received) {
  const applied = [];
  for (let next; (next = frameAt(lane, lane.through + 1));) {
    applied.push(apply(state, lane, next, received));
    if (next.outcome.status === 'handover_pending') break;
  }
  return applied;
}

// A stored center handover settles the receipt it belongs to, then lets
// contiguous later receipts proceed past the cleared delivery.
export function settleAfterHandover(state, routeId, sequence, received, proof) {
  const route = own(state.routes, routeId);
  const lane = route ? own(state.lanes, scopeKey(route.site, route.channel)) : null;
  if (!lane) return [];
  const frame = frameAt(lane, sequence);
  if (frame?.outcome?.status !== 'handover_pending') return drain(state, lane, received);
  requireThat(lane.through === sequence && lane.latest?.sequence === sequence,
    'receipt_chain', '待转交交付不在连续回执前端');
  const outcome = {
    status: 'confirmed', digest: route.digest,
    transfer: { ...frame.outcome.transfer, complete: true, digest: proof.digest, observed: proof.observed },
  };
  frame.outcome = outcome;
  lane.through = sequence;
  lane.latest = {
    sequence, observed: frame.observed, key: frame.key,
    status: 'confirmed', release: frame.body.release, action: frame.body.state,
  };
  return [{ sequence, ...outcome }, ...drain(state, lane, received)];
}

function hasPendingHandover(state, release, site, channel) {
  const route = routeFor(state, site, channel, release);
  if (!route) return false;
  const lane = own(state.lanes, scopeKey(site, channel));
  return Boolean(lane && lane.latest?.status === 'handover_pending');
}

export function missingRanges(lane) {
  const ranges = [];
  for (let index = lane.through + 1; index <= lane.highest;) {
    if (frameAt(lane, index)) {
      index += 1;
      continue;
    }
    const start = index;
    while (index <= lane.highest && !frameAt(lane, index)) index += 1;
    ranges.push({ start, end: index - 1 });
  }
  return ranges;
}

export function readiness(state, site, channel, at) {
  siteChannel(state, site, channel);
  const lane = laneFor(state, site, channel);
  const publication = activeRelease(state, site, channel, at);
  const publicationStatus = releaseState(state, publication, at);
  const last = lane.latest;
  const head = lane.through < lane.highest ? frameAt(lane, lane.through + 1) : null;
  let status;
  if (publicationStatus !== 'published') status = publicationStatus;
  else if (last?.status === 'handover_pending') status = 'awaiting_handover_proof';
  else if (lane.through < lane.highest) status = 'awaiting_prior_receipt';
  else if (!last || last.release !== publication.release) status = 'awaiting_current_receipt';
  else if (last.status !== 'confirmed') status = last.status;
  else if (!keyAt(state, last.key, at)) status = 'station_proof_inactive';
  else status = 'ready';
  const latestFrame = head ?? (last ? frameAt(lane, last.sequence) : null);
  return {
    site, channel, status, expected: publication?.release ?? null, publicationStatus,
    through: lane.through, highest: lane.highest, last,
    transfer: latestFrame?.outcome?.transfer ?? null,
    route: routeFor(state, site, channel, publication?.release ?? '')?.id ?? null,
    missing: missingRanges(lane),
  };
}

export function findReceipt(state, site, channel, sequence) {
  siteChannel(state, site, channel);
  return frameAt(laneFor(state, site, channel), sequence) ?? null;
}
