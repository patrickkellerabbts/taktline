import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BoardCard } from '@/components/board/BoardView';
import { carriedCards, mergeCarriedOver, parseCarriedOver, plannedPoints } from './sprint-scope';

function card(iid: number, storyPoints: number | null, over: Partial<BoardCard> = {}): BoardCard {
  return {
    id: `wp-${iid}`,
    iid,
    title: `Story ${iid}`,
    column: 'backlog',
    sprintNumber: null,
    isStory: true,
    storyPoints,
    labels: [],
    assignees: [],
    startDate: null,
    endDate: null,
    story: null,
    tasks: [],
    closedAt: null,
    ...over,
  };
}

function task(iid: number, closedAt: string | null): BoardCard['tasks'][number] {
  return {
    id: `wp-${iid}`,
    iid,
    title: `Task ${iid}`,
    column: closedAt ? 'done' : 'backlog',
    assignees: [],
    estimateSeconds: null,
    spentSeconds: null,
    closedAt,
  };
}

const closed = {
  state: 'closed' as const,
  completedPoints: 28,
  carriedOver: [
    { iid: 11, storyPoints: 3, tasks: [77] },
    { iid: 12, storyPoints: 3, tasks: [] },
  ],
};

test('geplanter Umfang eines abgeschlossenen Sprints zählt Unerledigtes mit', () => {
  assert.equal(plannedPoints(closed, [card(3, 28)]), 34);
});

test('ohne festgehaltenen Umfang gilt, was heute im Sprint ist', () => {
  assert.equal(plannedPoints({ ...closed, carriedOver: null }, [card(3, 28)]), 28);
  assert.equal(plannedPoints({ ...closed, state: 'active' }, [card(3, 5), card(4, null)]), 5);
});

test('Unerledigtes erscheint mit dem Stand vom Abschluss', () => {
  const later = card(11, 8, {
    column: 'done',
    sprintNumber: 2,
    closedAt: '2026-12-20T10:00:00.000Z',
    tasks: [task(77, '2026-12-10T10:00:00.000Z'), task(120, null)],
  });
  const result = carriedCards(closed, [card(3, 28), later, card(12, 3)]);
  assert.deepEqual(
    result.map((c) => ({ iid: c.iid, points: c.storyPoints, closedAt: c.closedAt, tasks: c.tasks.map((t) => t.iid) })),
    [
      { iid: 11, points: 3, closedAt: null, tasks: [77] },
      { iid: 12, points: 3, closedAt: null, tasks: [] },
    ],
  );
});

test('gelöschte Issues und offene Sprints liefern keine Karten', () => {
  assert.deepEqual(carriedCards(closed, [card(3, 28)]), []);
  assert.deepEqual(carriedCards({ ...closed, state: 'active' }, [card(11, 3)]), []);
  assert.deepEqual(carriedCards({ ...closed, carriedOver: null }, [card(11, 3)]), []);
});

test('zweiter Versuch nach einem Abbruch behält, was schon verschoben wurde', () => {
  const first = { iid: 11, storyPoints: 3, tasks: [77] };
  const rest = { iid: 12, storyPoints: 3, tasks: [] };
  assert.deepEqual(mergeCarriedOver([first, rest], [rest], [3, 12]), [first, rest]);
});

test('inzwischen im Sprint erledigt: gehört nicht mehr zum Unerledigten', () => {
  const finished = { iid: 11, storyPoints: 3, tasks: [] };
  assert.deepEqual(mergeCarriedOver([finished], [], [3, 11]), []);
});

test('JSON aus der Datenbank wird geprüft', () => {
  assert.equal(parseCarriedOver(null), null);
  assert.equal(parseCarriedOver([{ iid: 'x' }]), null);
  assert.deepEqual(parseCarriedOver([{ iid: 11, storyPoints: null, tasks: [77] }]), [
    { iid: 11, storyPoints: null, tasks: [77] },
  ]);
});
