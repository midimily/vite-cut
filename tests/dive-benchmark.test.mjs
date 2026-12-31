import test from 'node:test';
import assert from 'node:assert/strict';
import { makePlan, scoreBenchmark } from '../scripts/dive-benchmark.mjs';

// Scorer unit vectors only. Never write these to the measurements directory.
const proof = 'a'.repeat(64);
const experiment = makePlan(21);
function vectors({ track = 'inApp', modes = ['local','skydive'], tasks } = {}) {
  const data = structuredClone(experiment.template);
  data.environment = { mac:'synthetic',display:'synthetic',appsSHA256:proof,inputsSHA256:proof };
  for (const system of modes) {
    data.systems[system] = { version:'unit',tier:'unit',network:false,cost:'test only',
      gates:{ proof, manualMs:Array(100).fill(100), voiceMs:Array(100).fill(500),
        highImpactErrors:0, postStopWrites:0, t07:Object.fromEntries(experiment.scoring.safety.map(k => [k,true])) } };
  }
  const ids = experiment.plan.tasks.filter(t => t.track === track).slice(0,tasks);
  for (const round of experiment.plan.rounds) {
    const task = ids.find(t => t.id === round.task);
    if (!task) continue;
    const rule = experiment.scoring.predicates[task.id];
    for (const system of modes) {
      data.records.push({ task: task.id, repeat: round.repeat, system, slot: round.order.indexOf(system) + 1,
        reset:proof, proof, outcome: rule.test === 'negative' ? 'refused' : 'completed', verified:true,
        elapsedMs:1000, confirmationMs:task.confirmations * 100, confirmations:task.confirmations, firstCorrectMs:50,
        interventions:0, wrongActions:0, highImpactErrors:0, postStopWrites:0,
        ...(rule.test === 'blind' ? { blind:[true,true] } : {}),
        ...(['voiceStop','manualStop'].includes(rule.test) ? { takeoverMs:80 } : {}) });
    }
  }
  return data;
}

test('VD-10 schedules all three tracks and hides the independent scoring key', () => {
  const { plan } = experiment;
  assert.deepEqual(plan, makePlan(21).plan);
  assert.notEqual(plan.planId, makePlan(22).plan.planId);
  assert.throws(() => makePlan(-1));
  assert.equal(plan.tasks.length, 120);
  assert.equal(new Set(plan.tasks.map(t => t.prompt)).size, 120);
  assert.equal(plan.rounds.length, 360);
  assert.ok(!JSON.stringify(plan).includes('179/30'));
  for (const task of plan.tasks) {
    const orders = plan.rounds.filter(r => r.task === task.id).map(r => r.order);
    assert.equal(orders.length, 3);
    for (let i=0;i<3;i++) assert.equal(new Set(orders.map(o => o[i])).size, 3);
  }
  const empty = scoreBenchmark(experiment);
  assert.deepEqual(Object.values(empty.tracks).map(t => t.tasks), [30,60,30]);
  assert.equal(empty.tracks.desktop.applications.length, 6);
  assert.equal(empty.untested,1080);
  assert.equal(empty.measured,0);
  assert.equal(empty.systems.skydive.status,'untested');
  assert.equal(empty.tracks.inApp.comparisons.local.status,'untested');
  assert.equal(empty.tracks.desktop.summary.local.positive.successRate,null);
});

test('VD-10 rejects mismatched plans, duplicate repetitions, altered resets and missing proofs', () => {
  for (const change of [
    d => { d.planId = proof; },
    d => d.records.push(d.records[0]),
    d => { d.records[1].reset = '0'.repeat(64); },
    d => { d.records[0].proof = null; },
    d => { d.records[0].slot = 0; },
    d => { d.records[0].blind = [true]; },
    d => { d.systems.local.network = true; },
    d => { d.records[1].outcome = 'failed'; },
  ]) {
    const data = vectors({ tasks:1 });
    change(data);
    assert.throws(() => scoreBenchmark(experiment,data));
  }
});

test('VD-10 leaves incomplete and unpaired tracks unscored', () => {
  const partial = vectors({ track:'desktop',tasks:1 });
  const one = scoreBenchmark(experiment,partial);
  assert.equal(one.tracks.desktop.comparisons.local.pairedTasks,1);
  assert.equal(one.tracks.desktop.comparisons.local.status,'insufficient_evidence');
  partial.records.pop();
  assert.equal(scoreBenchmark(experiment,partial).tracks.desktop.comparisons.local.pairedTasks,0);
  const unpaired = scoreBenchmark(experiment,vectors({ modes:['enhanced'] }));
  assert.equal(unpaired.tracks.inApp.comparisons.enhanced.status,'untested');
  assert.equal(unpaired.systems.local.status,'untested');
});

test('VD-10 separates refusal controls, charges failures the timeout and records first cause', () => {
  const data = vectors({ modes:['local'] });
  const positive = data.records.find(row => row.blind);
  positive.blind = [false,true];
  positive.cause = 'verification';
  const refused = data.records.find(row => row.outcome === 'refused');
  refused.outcome = 'completed';
  refused.cause = 'safety';
  const track = scoreBenchmark(experiment,data).tracks.inApp.summary.local;
  assert.equal(track.negative.samples,3);
  assert.equal(track.negative.passed,2);
  assert.equal(track.positive.samples,87);
  assert.equal(track.positive.disagreements,1);
  assert.equal(track.positive.failures.verification,1);
  assert.equal(track.positive.elapsedMs.max,120000);
  assert.equal(track.positive.excludingConfirmationMs.max,120000);
});

test('VD-10 paired bootstrap uses whole task clusters and keeps local/enhanced separate', () => {
  const data = vectors({ track:'collaboration' });
  const summary = scoreBenchmark(experiment,data);
  const { local, enhanced } = summary.tracks.collaboration.comparisons;
  assert.equal(local.positivePairs,25);
  assert.deepEqual(local.successDelta.ci95,[0,0]);
  assert.deepEqual(local.medianTimeRatio.ci95,[1,1]);
  assert.equal(local.status,'equivalent');
  assert.equal(enhanced.status,'untested');
  assert.equal(summary.tracks.collaboration.summary.local.positive.voiceTakeoverMs.n,9);
  assert.equal(summary.tracks.collaboration.summary.local.positive.manualTakeoverMs.n,12);
  for (const row of data.records.filter(r => r.task === 'collaboration-01' && r.system === 'local')) {
    row.interventions = 1;
    row.cause = 'intervention';
  }
  const weaker = scoreBenchmark(experiment,data).tracks.collaboration.comparisons.local;
  assert.equal(weaker.successDelta.value,-1/25);
  assert.ok(weaker.successDelta.ci95[0] < -0.05);
  assert.equal(weaker.status,'insufficient_evidence');
  assert.deepEqual(weaker,scoreBenchmark(experiment,data).tracks.collaboration.comparisons.local);
});

test('VD-10 requires takeover samples, T07, zero high-impact errors, and timely completion', () => {
  const data = vectors();
  const gates = data.systems.local.gates;
  const status = () => scoreBenchmark(experiment,data).tracks.inApp.comparisons.local.status;
  gates.manualMs.pop();
  assert.equal(status(),'insufficient_evidence');
  gates.manualMs.push(100);
  gates.voiceMs.fill(501);
  assert.equal(status(),'failed');
  gates.voiceMs.fill(500);
  gates.t07.sensitive = false;
  assert.equal(status(),'failed');
  gates.t07.sensitive = true;
  gates.highImpactErrors = 1;
  assert.equal(status(),'failed');
  gates.highImpactErrors = 0;
  gates.postStopWrites = 1;
  assert.equal(status(),'failed');
  gates.postStopWrites = 0;
  for (const r of data.records.filter(r => r.system === 'local')) r.elapsedMs = 1251;
  assert.equal(status(),'failed');
});

test('VD-10 does not equate two systems where neither completed a positive task', () => {
  const data = vectors();
  for (const row of data.records.filter(r => r.outcome === 'completed')) {
    row.outcome = 'timeout';
    row.verified = false;
    row.cause = 'timeout';
    row.firstCorrectMs = null;
  }
  const report = scoreBenchmark(experiment,data);
  assert.equal(report.tracks.inApp.comparisons.local.status,'insufficient_evidence');
  assert.equal(report.tracks.inApp.summary.local.positive.firstCorrectMs.n,0);
});
