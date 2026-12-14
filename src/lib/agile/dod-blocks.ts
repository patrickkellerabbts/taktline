// DoD-Bausteine: Vorlagen im Scrum-Rahmen, aus denen sich die Definition of
// Done einer Story zusammensetzt. Ein Baustein kann eine Automatik tragen:
// Taktline hakt die gleichlautende Zeile einer Story dann selbst ab, sobald
// GitLab es belegt. Ohne Server-Abhängigkeiten, damit auch der Browser sie nutzt.
import type { StoryCriterion } from './story';

export const DOD_AUTO = {
  'mr-merged': 'Merge Request gemergt',
  'pipeline-green': 'Pipeline grün',
} as const;
export type DodAuto = keyof typeof DOD_AUTO;
export type DodBlock = { text: string; auto?: DodAuto };

export const DOD_BLOCKS_MAX = 20;

export function isDodAuto(value: unknown): value is DodAuto {
  return typeof value === 'string' && Object.hasOwn(DOD_AUTO, value);
}

export function parseDodBlocks(value: unknown): DodBlock[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((entry): DodBlock[] => {
      const { text, auto } = (entry ?? {}) as { text?: unknown; auto?: unknown };
      if (typeof text !== 'string' || !text.trim()) return [];
      return [{ text: text.replace(/\s+/g, ' ').trim(), ...(isDodAuto(auto) ? { auto } : {}) }];
    })
    .slice(0, DOD_BLOCKS_MAX);
}

/** CLI-Schreibweise: "Text" oder "Text=mr-merged". */
export function parseDodBlockLine(line: string): DodBlock {
  const match = line.match(/^(.*)=([a-z-]+)$/);
  if (match && isDodAuto(match[2])) return { text: match[1].trim(), auto: match[2] };
  return { text: line.trim() };
}

export type MrStatus = { state: string; pipelineStatus: string | null };

/**
 * Belegt GitLab die Automatik? Es braucht mindestens einen Merge Request (an
 * der Story oder ihren Tasks); geschlossene, nicht gemergte zählen nicht.
 */
export function autoMet(auto: DodAuto, mrs: readonly MrStatus[]): boolean {
  const relevant = mrs.filter((m) => m.state !== 'closed');
  if (relevant.length === 0) return false;
  return auto === 'mr-merged'
    ? relevant.every((m) => m.state === 'merged')
    : relevant.every((m) => m.pipelineStatus === 'success');
}

/** Hakt Zeilen ab, deren Baustein-Automatik erfüllt ist. Ein Häkchen geht nie weg. */
export function applyAutoDod(
  dod: readonly StoryCriterion[],
  blocks: readonly DodBlock[],
  mrs: readonly MrStatus[],
): StoryCriterion[] {
  return dod.map((item) => {
    const auto = blocks.find((b) => b.text === item.text)?.auto;
    return !item.done && auto && autoMet(auto, mrs) ? { ...item, done: true } : item;
  });
}
