import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyAutoDod, autoMet, parseDodBlocks, parseDodBlockLine } from './dod-blocks';

const blocks = parseDodBlocks([
  { text: 'Code fertig' },
  { text: 'Review im Merge Request', auto: 'mr-merged' },
  { text: 'Pipeline grün', auto: 'pipeline-green' },
]);

describe('parseDodBlocks', () => {
  it('übernimmt gültige Bausteine und verwirft den Rest', () => {
    assert.deepEqual(parseDodBlocks([{ text: ' Code ' }, { text: '' }, { text: 'X', auto: 'unbekannt' }, 'kaputt']), [
      { text: 'Code' },
      { text: 'X' },
    ]);
  });

  it('liest die CLI-Schreibweise Text=automatik', () => {
    assert.deepEqual(parseDodBlockLine('Review im Merge Request=mr-merged'), { text: 'Review im Merge Request', auto: 'mr-merged' });
    assert.deepEqual(parseDodBlockLine('Code fertig'), { text: 'Code fertig' });
  });
});

describe('autoMet', () => {
  it('braucht mindestens einen Merge Request', () => {
    assert.equal(autoMet('mr-merged', []), false);
  });

  it('ist bei mr-merged erfüllt, wenn alle nicht geschlossenen MRs gemergt sind', () => {
    assert.equal(autoMet('mr-merged', [{ state: 'merged', pipelineStatus: null }, { state: 'closed', pipelineStatus: null }]), true);
    assert.equal(autoMet('mr-merged', [{ state: 'merged', pipelineStatus: null }, { state: 'opened', pipelineStatus: null }]), false);
  });

  it('ist bei pipeline-green erfüllt, wenn alle nicht geschlossenen MRs eine grüne Pipeline haben', () => {
    assert.equal(autoMet('pipeline-green', [{ state: 'merged', pipelineStatus: 'success' }]), true);
    assert.equal(autoMet('pipeline-green', [{ state: 'merged', pipelineStatus: 'success' }, { state: 'opened', pipelineStatus: 'failed' }]), false);
    assert.equal(autoMet('pipeline-green', [{ state: 'merged', pipelineStatus: null }]), false);
  });
});

describe('applyAutoDod', () => {
  const dod = [
    { text: 'Code fertig', done: false },
    { text: 'Review im Merge Request', done: false },
    { text: 'Pipeline grün', done: false },
    { text: 'Eigener Punkt', done: false },
  ];

  it('hakt nur Punkte mit erfüllter Automatik ab', () => {
    const next = applyAutoDod(dod, blocks, [{ state: 'merged', pipelineStatus: 'running' }]);
    assert.deepEqual(next.map((c) => c.done), [false, true, false, false]);
  });

  it('nimmt nie ein Häkchen weg', () => {
    const next = applyAutoDod([{ text: 'Review im Merge Request', done: true }], blocks, []);
    assert.deepEqual(next, [{ text: 'Review im Merge Request', done: true }]);
  });
});
