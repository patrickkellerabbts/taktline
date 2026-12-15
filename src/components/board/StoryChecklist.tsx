'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { RefreshCw } from 'lucide-react';
import { checkStoryItemAction, refreshStoryDodAction } from '@/app/projects/[id]/board/actions';
import type { DodBlock } from '@/lib/agile/dod-blocks';
import type { StoryCriterion } from '@/lib/agile/story';
import type { BoardCard } from './BoardView';

// Stand der Story auf einen Blick: was von DoD und Akzeptanzkriterien schon
// erledigt ist. Jedes Häkchen geht sofort nach GitLab, wie dort in der Issue.
// Zeilen aus Bausteinen mit Automatik hakt Taktline selbst ab; der Abgleich holt
// dafür die Merge Requests der Story und ihrer Tasks frisch aus GitLab.

type List = 'dod' | 'criteria';

export function StoryChecklist({ card, dodBlocks }: { card: BoardCard; dodBlocks: DodBlock[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [lists, setLists] = useState({ dod: card.story?.dod ?? [], criteria: card.story?.criteria ?? [] });

  if (lists.dod.length === 0 && lists.criteria.length === 0) return null;

  function toggle(list: List, item: StoryCriterion) {
    const previous = lists;
    const done = !item.done;
    setLists({ ...lists, [list]: lists[list].map((c) => (c.text === item.text ? { ...c, done } : c)) });
    setError(null);
    startTransition(async () => {
      const result = await checkStoryItemAction(card.id, list, item.text, done);
      if (!result.ok) {
        setLists(previous);
        setError(result.error);
        return;
      }
      router.refresh();
    });
  }

  function refresh() {
    setError(null);
    startTransition(async () => {
      const result = await refreshStoryDodAction(card.id);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setLists({ dod: result.dod, criteria: result.criteria });
      router.refresh();
    });
  }

  return (
    <section className="story-tasks" aria-label="Stand der Story">
      {lists.dod.some((c) => !c.done && dodBlocks.some((b) => b.auto && b.text === c.text)) && (
        <div className="story-tasks__hd">
          <div style={{ flex: 1 }} />
          <button type="button" className="btn btn--ghost btn--sm" onClick={refresh} disabled={pending}>
            <RefreshCw size={12} /> Mit GitLab abgleichen
          </button>
        </div>
      )}
      {(
        [
          ['dod', 'Definition of Done'],
          ['criteria', 'Akzeptanzkriterien'],
        ] as const
      ).map(
        ([list, title]) =>
          lists[list].length > 0 && (
            <fieldset key={list} className="done-check__group">
              <legend>
                {title}{' '}
                <span className="mono tabnum">
                  {lists[list].filter((c) => c.done).length}/{lists[list].length}
                </span>
              </legend>
              {lists[list].map((item) => (
                <label key={item.text} className="done-check__item">
                  <input type="checkbox" checked={item.done} onChange={() => toggle(list, item)} disabled={pending} />
                  {item.text}
                </label>
              ))}
            </fieldset>
          ),
      )}
      {error && (
        <div role="alert" className="story-dialog__error">
          {error}
        </div>
      )}
    </section>
  );
}
