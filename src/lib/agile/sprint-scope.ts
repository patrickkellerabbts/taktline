// Geplanter Umfang eines abgeschlossenen Sprints. Unerledigtes verliert beim
// Abschluss sein Sprint-Label; ohne festgehaltenen Stand fehlte es rückwirkend
// in Burndown und Review, und jeder Sprint sähe vollständig erledigt aus.
import type { BoardCard } from '@/components/board/BoardView';
import type { SprintInfo } from './sprints';

/** Unerledigte Aufgabe mit Punkten und Tasks (IIDs), wie sie beim Abschluss waren. */
export type CarriedOver = { iid: number; storyPoints: number | null; tasks: number[] };

function isCarriedOver(raw: unknown): raw is CarriedOver {
  const o = raw as Partial<CarriedOver> | null;
  return (
    typeof o?.iid === 'number' &&
    (o.storyPoints === null || typeof o.storyPoints === 'number') &&
    Array.isArray(o.tasks) &&
    o.tasks.every((iid) => typeof iid === 'number')
  );
}

/** null = nicht festgehalten (Sprint offen oder vor Einführung der Spalte abgeschlossen). */
export function parseCarriedOver(raw: unknown): CarriedOver[] | null {
  return Array.isArray(raw) && raw.every(isCarriedOver) ? raw : null;
}

/**
 * Stand für den Abschluss. Brach ein früherer Versuch ab, sind seine schon
 * verschobenen Aufgaben nicht mehr im Sprint und kommen aus `previous`.
 */
export function mergeCarriedOver(previous: CarriedOver[], open: CarriedOver[], sprintIids: number[]): CarriedOver[] {
  return [...previous.filter((c) => !sprintIids.includes(c.iid)), ...open];
}

/**
 * Unerledigte Karten eines abgeschlossenen Sprints mit dem Stand von damals.
 * Immer offen: Was später fertig wird, zählt für den späteren Sprint.
 */
export function carriedCards(sprint: Pick<SprintInfo, 'state' | 'carriedOver'>, cards: BoardCard[]): BoardCard[] {
  if (sprint.state !== 'closed' || !sprint.carriedOver) return [];
  return sprint.carriedOver.flatMap((c) => {
    const card = cards.find((x) => x.iid === c.iid);
    if (!card) return [];
    return [
      { ...card, storyPoints: c.storyPoints, closedAt: null, tasks: card.tasks.filter((t) => c.tasks.includes(t.iid)) },
    ];
  });
}

/** Geplante Story Points; `sprintCards` sind die Karten, die heute im Sprint stehen. */
export function plannedPoints(
  sprint: Pick<SprintInfo, 'state' | 'completedPoints' | 'carriedOver'>,
  sprintCards: BoardCard[],
): number {
  const sum = (items: Array<{ storyPoints: number | null }>) => items.reduce((n, i) => n + (i.storyPoints ?? 0), 0);
  if (sprint.state !== 'closed' || !sprint.carriedOver) return sum(sprintCards);
  return (sprint.completedPoints ?? 0) + sum(sprint.carriedOver);
}
