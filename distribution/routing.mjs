import { authenticate, siteChannel } from '../domain/roster.mjs';
import { compareInventory } from '../domain/protocol.mjs';
import { targetedRelease } from './catalog.mjs';
import { settleAfterHandover } from './receipts.mjs';
import { day, hash, id, own, requireThat, scopeKey } from '../domain/values.mjs';

const signingDelay = 2 * day;

export const deliveryKey = (release, site, sequence) => release + '/' + site + '/' + sequence;

export function routeFor(state, site, channel, release) {
  return Object.values(state.routes ?? {}).find((route) =>
    route.site === site && route.channel === channel && route.release === release) ?? null;
}

export function centerCovers(state, centerId, channel, site) {
  const key = own(state.roster.keys, centerId);
  return Boolean(key && key.role === 'center' && key.channels.includes(channel) &&
    (key.sites.length === 0 || key.sites.includes(site)));
}

function revisionOf(route, revision) {
  return route.revisions.find((entry) => entry.revision === revision) ?? null;
}

function nextRevision(route, revision) {
  return route.revisions.find((entry) => entry.revision === revision + 1) ?? null;
}

export function currentRevision(route) {
  return route.revisions.at(-1);
}

export function registerRoute(state, material, received) {
  const body = material.body;
  const owner = authenticate(state, material, 'supervisor', body.channel, [body.site], received, signingDelay);
  siteChannel(state, body.site, body.channel);
  targetedRelease(state, body.release, body.site, body.channel);
  requireThat(centerCovers(state, body.center, body.channel, body.site),
    'center_scope', '转交中心须为获准该渠道及站点的中心资格');
  requireThat(!own(state.routes, body.route), 'route_exists', '路线代号已登记');
  requireThat(!routeFor(state, body.site, body.channel, body.release),
    'route_duplicate', '该站点此稿已有转交路线');
  state.routes[body.route] = {
    id: body.route, channel: body.channel, release: body.release, site: body.site,
    digest: targetedRelease(state, body.release, body.site, body.channel).digest,
    revisions: [{
      revision: 1, center: body.center, by: owner.id, at: received, reason: '登记转交路线',
    }],
    handovers: {},
  };
  return {
    route: body.route, revision: 1, site: body.site, channel: body.channel,
    release: body.release, center: body.center, status: 'routed',
  };
}

export function reassignRoute(state, material, received) {
  const body = material.body;
  const route = own(state.routes, body.route);
  requireThat(route, 'unknown_route', '未登记此路线');
  const signer = authenticate(state, material, ['supervisor', 'custodian'],
    route.channel, [route.site], received, signingDelay);
  const latest = currentRevision(route);
  requireThat(body.revision === latest.revision + 1, 'route_revision_gap', '换派修订号须连续向前');
  requireThat(material.time >= latest.at, 'route_revision_time', '换派签署不能早于上一修订');
  requireThat(centerCovers(state, body.center, route.channel, route.site),
    'center_scope', '转交中心须为获准该渠道及站点的中心资格');
  route.revisions.push({
    revision: body.revision, center: body.center, by: signer.id, at: received, reason: body.reason,
  });
  return {
    route: body.route, revision: body.revision, center: body.center, status: 'reassigned',
    effective: received, previous: latest.center,
  };
}

export function handoverRevisionAllowed(route, revision, time) {
  const assigned = revisionOf(route, revision);
  if (!assigned) return { allowed: false, reason: 'unknown_revision' };
  const next = nextRevision(route, revision);
  if (time < assigned.at) return { allowed: false, reason: 'before_assignment' };
  if (next && time >= next.at) return { allowed: false, reason: 'center_replaced' };
  return { allowed: true, center: assigned.center, revision: assigned.revision };
}

export function acceptHandover(state, material, received) {
  const body = material.body;
  const route = own(state.routes, body.route);
  requireThat(route, 'unknown_route', '未登记此路线');
  requireThat(body.site === route.site && body.release === route.release,
    'handover_target', '交接材料不属于此路线');
  targetedRelease(state, body.release, body.site, route.channel);
  const revision = revisionOf(route, body.revision);
  requireThat(revision, 'unknown_revision', '未登记此路线修订');
  const signer = authenticate(state, material, 'center', route.channel, [route.site], received, signingDelay);
  requireThat(signer.id === revision.center, 'handover_signer',
    '交接材料须由对应修订的转交中心签署');
  const allowed = handoverRevisionAllowed(route, body.revision, material.time);
  requireThat(allowed.allowed, 'handover_revision',
    allowed.reason === 'center_replaced' ? '该中心已被替换，未交接材料只能经新安排交付' :
      '交接签署不在该中心获准转交的时段');
  const key = deliveryKey(body.release, body.site, body.sequence);
  const digest = hash(material.original);
  const former = own(route.handovers, key);
  if (former) {
    requireThat(former.digest === digest, 'handover_conflict', '同一交付已有不同的转交材料');
    return { status: 'duplicate', route: route.id, sequence: body.sequence,
      through: laneThrough(state, route.site, route.channel), digest };
  }
  const matched = matchingReceipt(state, route, body.sequence);
  route.handovers[key] = {
    route: route.id, revision: body.revision, center: revision.center, site: body.site,
    release: body.release, sequence: body.sequence, key: signer.id, observed: material.time,
    received, digest,
    receipt: matched ? { digest: matched.digest, key: matched.key } : null,
  };
  const settled = settleAfterHandover(state, route.id, body.sequence, received, route.handovers[key]);
  return { status: 'stored', route: route.id, sequence: body.sequence, center: revision.center,
    revision: body.revision, digest, through: laneThrough(state, route.site, route.channel),
    matchedReceipt: Boolean(matched), settled };
}

function matchingReceipt(state, route, sequence) {
  const lane = own(state.lanes, scopeKey(route.site, route.channel));
  const frame = lane ? own(lane.frames, sequence) : null;
  if (!frame || frame.body.release !== route.release || frame.body.state !== 'installed') return null;
  const difference = compareInventory(
    targetedRelease(state, route.release, route.site, route.channel).files, frame.body.files);
  return Object.values(difference).some((items) => items.length) ? null : frame;
}

function laneThrough(state, site, channel) {
  const lane = own(state.lanes, scopeKey(site, channel));
  return lane?.through ?? 0;
}

export function routeGate(state, release, site, sequence) {
  const route = routeFor(state, site, release.channel, release.release);
  if (!route) return null;
  const proof = own(route.handovers, deliveryKey(route.release, site, sequence));
  return {
    route: route.id, required: true, complete: Boolean(proof),
    center: proof?.center ?? currentRevision(route).center,
    revision: proof?.revision ?? currentRevision(route).revision,
    digest: proof?.digest ?? null,
    observed: proof?.observed ?? null,
    receipt: proof?.receipt ?? null,
  };
}

export function routeSummary(state, route, at) {
  const handovers = Object.values(route.handovers).sort((left, right) =>
    left.sequence - right.sequence || left.received - right.received);
  const current = currentRevision(route);
  return {
    route: route.id, site: route.site, channel: route.channel, release: route.release,
    digest: route.digest, center: current.center, revision: current.revision,
    revisions: route.revisions, handovers,
    handoversReceived: Object.values(route.handovers).filter((proof) => proof.received <= at).length,
  };
}

export function routeDetails(state, query, at) {
  const requested = query.route === undefined ? null : id(query.route, '路线代号');
  if (requested) {
    const route = own(state.routes, requested);
    requireThat(route, 'unknown_route', '未登记此路线');
    return routeSummary(state, route, at);
  }
  const site = query.site === undefined ? null : id(query.site, '站点');
  const channel = query.channel === undefined ? null : id(query.channel, '渠道');
  const release = query.release === undefined ? null : id(query.release, '稿号');
  requireThat(site && channel && release, 'route_query',
    '请提供路线代号，或同时提供站点、渠道和稿号');
  const route = routeFor(state, site, channel, release);
  requireThat(route, 'unknown_route', '该站点此稿没有转交路线');
  return routeSummary(state, route, at);
}
