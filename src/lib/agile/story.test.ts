import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildStoryDescription, openDoneItems, parseStoryDescription, type StoryFields } from './story';

const fields: StoryFields = {
  role: 'Spielleiterin',
  goal: 'eine Runde starten',
  benefit: 'die Klasse loslegen kann',
  criteria: [{ text: 'Startknopf vorhanden', done: true }],
  dod: [
    { text: 'Code fertig', done: true },
    { text: 'Unit-Tests grün', done: true },
    { text: 'Review im Merge Request', done: false },
  ],
  notes: 'Freie Notiz',
};

describe('Definition of Done pro Story', () => {
  it('steht als eigene Checkliste nach den Akzeptanzkriterien', () => {
    const text = buildStoryDescription(fields);
    assert.match(
      text,
      /### Akzeptanzkriterien\n\n- \[x\] Startknopf vorhanden\n\n### Definition of Done\n\n- \[x\] Code fertig\n- \[x\] Unit-Tests grün\n- \[ \] Review im Merge Request\n\nFreie Notiz$/,
    );
  });

  it('übersteht Bauen und Parsen unverändert', () => {
    assert.deepEqual(parseStoryDescription(buildStoryDescription(fields)), fields);
  });

  it('liest eine DoD ohne Akzeptanzkriterien, auch mit in GitLab abgehakten Punkten', () => {
    const parsed = parseStoryDescription('### Definition of Done\n\n- [X] Code fertig\n- [ ] Doku nachgeführt\n');
    assert.deepEqual(parsed.criteria, []);
    assert.deepEqual(parsed.dod, [
      { text: 'Code fertig', done: true },
      { text: 'Doku nachgeführt', done: false },
    ]);
  });

  it('lässt bestehende Stories ohne DoD leer', () => {
    const parsed = parseStoryDescription('### Akzeptanzkriterien\n\n- [ ] Startknopf vorhanden');
    assert.deepEqual(parsed.dod, []);
    assert.equal(buildStoryDescription(parsed), '### Akzeptanzkriterien\n\n- [ ] Startknopf vorhanden');
  });
});

describe('openDoneItems', () => {
  it('nennt offene DoD-Punkte, Kriterien und Tasks', () => {
    const open = openDoneItems(
      { criteria: [{ text: 'Startknopf vorhanden', done: false }], dod: fields.dod },
      [
        { iid: 12, title: 'Endpunkt bauen', done: false },
        { iid: 13, title: 'Screen anbinden', done: true },
      ],
    );
    assert.deepEqual(open, [
      'DoD: Review im Merge Request',
      'Akzeptanzkriterium: Startknopf vorhanden',
      'Task #12: Endpunkt bauen',
    ]);
  });

  it('ist leer, wenn alles erfüllt ist', () => {
    assert.deepEqual(openDoneItems({ criteria: [], dod: [{ text: 'Code fertig', done: true }] }, []), []);
  });
});
