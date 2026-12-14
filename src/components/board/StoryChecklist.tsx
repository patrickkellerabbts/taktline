'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { checkStoryItemAction } from '@/app/projects/[id]/board/actions';
import type { StoryCriterion } from '@/lib/agile/story';
import type { BoardCard } from './BoardView';

// Stand der Story auf einen Blick: was von DoD und Akzeptanzkriterien schon
// erledigt ist. Jedes Häkchen geht sofort nach GitLab, wie dort in der Issue.

type List = 'dod' | 'criteria';

export function StoryChecklist({ card }: { card: BoardCard }) {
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

  return (
    <section className="story-tasks" aria-label="Stand der Story">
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
