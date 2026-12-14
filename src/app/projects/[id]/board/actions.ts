'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { auth } from '@/auth';
import { setWipLimit } from '@/lib/agile/frame-ops';
import { prisma } from '@/lib/db';
import { getGitlabClientForUser } from '@/lib/gitlab/client';
import { parseGanttMeta, serializeGanttMeta, stripGanttMeta, type GanttMeta } from '@/lib/gitlab/meta';
import { markSelfPush } from '@/lib/gitlab/self-push';
import { refreshStoryDod } from '@/lib/gitlab/sync';
import { parseDodBlocks } from '@/lib/agile/dod-blocks';
import { GitlabTokenExpiredError } from '@/lib/auth/encrypted-adapter';
import { logger } from '@/lib/logger';
import {
  BOARD_COLUMNS,
  STORY_LABEL,
  columnForIssue,
  isBoardColumnId,
  isReservedLabel,
  isStory,
  labelNames,
  planColumnLabels,
  planSprintLabels,
  sprintLabel,
  sprintNumberOf,
  type BoardColumnId,
} from '@/lib/agile/board';
import { buildStoryDescription, mergeCriteria, openDoneItems, parseStoryDescription, type StoryCriterion } from '@/lib/agile/story';
import { recordBoardSnapshot } from '@/lib/agile/flow';

type ActionResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; error: string; sessionExpired?: boolean };

function failure(err: unknown, context: Record<string, unknown>, message: string): ActionResult<never> {
  if (err instanceof GitlabTokenExpiredError) {
    return {
      ok: false,
      error: 'GitLab-Session abgelaufen. Bitte abmelden und neu anmelden.',
      sessionExpired: true,
    };
  }
  logger.error({ err: err instanceof Error ? err.message : String(err), ...context }, message);
  return { ok: false, error: err instanceof Error ? err.message : message };
}

function revalidateProject(projectId: string) {
  revalidatePath(`/projects/${projectId}/board`);
  revalidatePath(`/projects/${projectId}/gantt`);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function fallbackEnd(start: Date): Date {
  const end = new Date(start);
  end.setDate(end.getDate() + 14);
  return end;
}

/** GitLab liefert Labels als Strings, Assignees in snake_case. */
function gitlabAssignees(input: unknown) {
  if (!Array.isArray(input)) return [];
  return input.flatMap((a) => {
    const o = a as { id?: unknown; username?: unknown; name?: unknown; avatar_url?: unknown };
    if (typeof o?.id !== 'number' || typeof o.username !== 'string') return [];
    return [
      {
        id: o.id,
        username: o.username,
        name: typeof o.name === 'string' ? o.name : o.username,
        avatarUrl: typeof o.avatar_url === 'string' ? o.avatar_url : undefined,
      },
    ];
  });
}

// ─── Karte verschieben ───────────────────────────────────────────────────────

/**
 * Verschiebt eine Karte. `orderedIds` ist die neue Reihenfolge der Zielspalte
 * inklusive der Karte selbst. Die Reihenfolge bleibt in der App-DB; nach GitLab
 * geht nur ein Spaltenwechsel, sonst würde jedes Sortieren Issues anfassen.
 *
 * Eine Story kommt nur nach Done, wenn ihre DoD, ihre Akzeptanzkriterien und
 * ihre Tasks erledigt sind. Sonst braucht es eine Begründung (`doneCheck.reason`),
 * die als Kommentar am Issue und im Audit-Log landet. Die allgemeine DoD des
 * Projekts bestätigt der Done-Dialog; nicht bestätigte Punkte kommen als
 * `doneCheck.unconfirmed` mit und zählen ebenfalls als offen.
 */
export async function moveBoardCardAction(
  projectId: string,
  workPackageId: string,
  target: BoardColumnId,
  orderedIds: string[],
  doneCheck?: { unconfirmed: string[]; reason: string },
): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: 'Nicht angemeldet' };
  if (!isBoardColumnId(target)) return { ok: false, error: 'Unbekannte Spalte' };

  const wp = await prisma.workPackage.findFirst({
    where: { id: workPackageId, projectId, deletedAt: null },
    select: {
      gitlabIssueIid: true,
      stateCache: true,
      labelsCache: true,
      descriptionCache: true,
      isSummary: true,
      project: { select: { gitlabProjectId: true, dodBlocks: true } },
    },
  });
  if (!wp) return { ok: false, error: 'Karte nicht gefunden' };
  if (wp.isSummary) return { ok: false, error: 'Summary-Tasks liegen nicht auf dem Board' };

  const names = labelNames(wp.labelsCache);
  const from = columnForIssue(wp.stateCache, names);
  let open: string[] = [];
  if (target === 'done' && from !== 'done' && isStory(names)) {
    let description = wp.descriptionCache;
    const autoTexts = parseDodBlocks(wp.project.dodBlocks).flatMap((b) => (b.auto ? [b.text] : []));
    if (parseStoryDescription(stripGanttMeta(description)).dod.some((c) => !c.done && autoTexts.includes(c.text))) {
      // Merge und Pipeline erreichen Taktline nicht per Webhook: vor dem Urteil frisch abgleichen.
      try {
        const client = await getGitlabClientForUser(session.user.id);
        await refreshStoryDod(client, wp.project.gitlabProjectId, workPackageId);
        description =
          (await prisma.workPackage.findUnique({ where: { id: workPackageId }, select: { descriptionCache: true } }))
            ?.descriptionCache ?? description;
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : String(err), workPackageId }, 'DoD-Abgleich vor Done fehlgeschlagen');
      }
    }
    const tasks = await prisma.workPackage.findMany({
      where: { storyId: workPackageId, isTask: true, deletedAt: null },
      select: { gitlabIssueIid: true, titleCache: true, stateCache: true },
    });
    open = openDoneItems(
      parseStoryDescription(stripGanttMeta(description)),
      tasks.map((t) => ({ iid: t.gitlabIssueIid, title: t.titleCache, done: t.stateCache === 'closed' })),
    ).concat((doneCheck?.unconfirmed ?? []).map((item) => `DoD Projekt: ${item}`));
  }
  const reason = doneCheck?.reason.trim() ?? '';
  if (open.length > 0 && !reason) {
    return { ok: false, error: `Noch nicht fertig: ${open.join('; ')}. Nach Done nur mit Begründung.` };
  }
  const { add, remove } = planColumnLabels(names, target);
  const nextState = target === 'done' ? 'closed' : 'opened';
  const stateChanged = nextState !== wp.stateCache;

  try {
    let labelsCache: unknown = wp.labelsCache;
    let closedAt: Date | null | undefined;

    if (add.length > 0 || remove.length > 0 || stateChanged) {
      const client = await getGitlabClientForUser(session.user.id);
      const payload: Record<string, unknown> = {};
      // add/remove statt der ganzen Liste: so überschreibt das Board keine
      // Labels, die jemand gerade in GitLab gesetzt hat.
      if (add.length > 0) payload.addLabels = add.join(',');
      if (remove.length > 0) payload.removeLabels = remove.join(',');
      if (stateChanged) payload.stateEvent = nextState === 'closed' ? 'close' : 'reopen';

      markSelfPush(wp.gitlabIssueIid, projectId);
      const issue = (await client.Issues.edit(
        wp.project.gitlabProjectId,
        wp.gitlabIssueIid,
        payload,
      )) as unknown as { labels?: unknown; closed_at?: string | null };

      if (open.length > 0) {
        await client.IssueNotes.create(
          wp.project.gitlabProjectId,
          wp.gitlabIssueIid,
          `Nach Done verschoben, obwohl noch offen:\n\n${open.map((o) => `- ${o}`).join('\n')}\n\n**Begründung:** ${reason}`,
        );
      }

      labelsCache = Array.isArray(issue.labels)
        ? labelNames(issue.labels).map((name) => ({ name }))
        : names
            .filter((n) => !remove.includes(n))
            .concat(add)
            .map((name) => ({ name }));
      if (stateChanged) {
        closedAt = nextState === 'closed' ? new Date(issue.closed_at ?? Date.now()) : null;
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.workPackage.update({
        where: { id: workPackageId },
        data: {
          labelsCache: labelsCache as object,
          stateCache: nextState,
          ...(closedAt !== undefined ? { closedAt } : {}),
        },
      });
      for (const [index, id] of orderedIds.entries()) {
        await tx.workPackage.updateMany({
          where: { id, projectId },
          data: { boardRank: index },
        });
      }
      if (from !== target) {
        await tx.auditLog.create({
          data: {
            userId: session.user.id,
            action: 'work_package.update',
            entityType: 'WorkPackage',
            entityId: workPackageId,
            // `state` nur bei echtem Wechsel: die Velocity in /reports zählt
            // jeden Eintrag mit after.state = "closed" als Schliessung.
            before: { column: from, ...(stateChanged ? { state: wp.stateCache } : {}) },
            after: {
              column: target,
              ...(stateChanged ? { state: nextState } : {}),
              ...(open.length > 0 ? { override: reason, open } : {}),
            },
          },
        });
      }
    });

    if (from !== target) await recordBoardSnapshot(projectId);
    revalidateProject(projectId);
    return { ok: true };
  } catch (err) {
    return failure(err, { workPackageId, target }, 'Verschieben fehlgeschlagen');
  }
}

// ─── User Stories ────────────────────────────────────────────────────────────

const isoDateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const StoryInputSchema = z
  .object({
    title: z.string().trim().min(1, 'Titel darf nicht leer sein'),
    role: z.string().trim(),
    goal: z.string().trim(),
    benefit: z.string().trim(),
    criteria: z.array(z.string()),
    dod: z.array(z.string()),
    notes: z.string(),
    storyPoints: z.number().int().min(0, 'Story Points dürfen nicht negativ sein').nullable(),
    sprintNumber: z.number().int().positive().nullable(),
    assigneeIds: z.array(z.number().int().positive()),
    labels: z.array(z.string()),
    startDate: isoDateString.nullable(),
    endDate: isoDateString.nullable(),
  })
  .refine((s) => Boolean(s.role) === Boolean(s.goal), {
    message: '„Als …“ und „möchte ich …“ gehören zusammen',
  })
  .refine((s) => !s.benefit || Boolean(s.goal), {
    message: '„damit …“ braucht auch „Als …“ und „möchte ich …“',
  })
  .refine((s) => Boolean(s.startDate) === Boolean(s.endDate), {
    message: 'Start und Ende bitte zusammen setzen oder beide leer lassen',
  })
  .refine((s) => !s.startDate || !s.endDate || s.endDate >= s.startDate, {
    message: 'Ende darf nicht vor Start liegen',
  });

export type StoryInput = z.input<typeof StoryInputSchema>;

/** Abgeschlossene Sprints nehmen nichts mehr auf und geben nichts mehr her. */
async function sprintChangeError(
  projectId: string,
  from: number | null,
  to: number | null,
): Promise<string | null> {
  if (from === to) return null;
  const numbers = [from, to].filter((n): n is number => n !== null);
  const sprints = await prisma.sprint.findMany({
    where: { projectId, number: { in: numbers } },
    select: { number: true, state: true },
  });
  if (sprints.find((s) => s.number === from)?.state === 'closed') {
    return 'Aufgaben abgeschlossener Sprints bleiben dort';
  }
  if (to !== null) {
    const target = sprints.find((s) => s.number === to);
    if (!target) return 'Sprint nicht gefunden';
    if (target.state === 'closed') return 'Dieser Sprint ist abgeschlossen';
  }
  return null;
}

export async function createStoryAction(
  projectId: string,
  rawInput: StoryInput,
  column: BoardColumnId,
): Promise<ActionResult<{ workPackageId: string; gitlabIssueIid: number }>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: 'Nicht angemeldet' };

  const parsed = StoryInputSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  const input = parsed.data;
  if (!isBoardColumnId(column) || column === 'done') {
    return { ok: false, error: 'Neue Stories können nicht direkt in „Done“ liegen' };
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, gitlabProjectId: true },
  });
  if (!project) return { ok: false, error: 'Projekt nicht gefunden' };

  const sprintError = await sprintChangeError(project.id, null, input.sprintNumber);
  if (sprintError) return { ok: false, error: sprintError };

  const meta: GanttMeta = {};
  if (input.startDate) meta.start_date = input.startDate;
  if (input.storyPoints !== null) meta.story_points = input.storyPoints;
  const description = serializeGanttMeta(
    buildStoryDescription({
      role: input.role,
      goal: input.goal,
      benefit: input.benefit,
      criteria: mergeCriteria(input.criteria, []),
      dod: mergeCriteria(input.dod, []),
      notes: input.notes,
    }),
    meta,
  );

  const columnLabel = BOARD_COLUMNS.find((c) => c.id === column)?.label;
  const labels = [
    STORY_LABEL,
    ...(columnLabel ? [columnLabel] : []),
    ...(input.sprintNumber !== null ? [sprintLabel(input.sprintNumber)] : []),
    ...input.labels.filter((l) => !isReservedLabel(l)),
  ];

  try {
    const client = await getGitlabClientForUser(session.user.id);
    const issue = (await client.Issues.create(project.gitlabProjectId, input.title, {
      description,
      labels: labels.join(','),
      ...(input.assigneeIds.length > 0 ? { assigneeIds: input.assigneeIds } : {}),
      ...(input.endDate ? { dueDate: input.endDate } : {}),
    })) as unknown as { iid?: number; assignees?: unknown };
    if (typeof issue.iid !== 'number') {
      return { ok: false, error: 'GitLab lieferte keine Issue-IID zurück' };
    }
    const iid = issue.iid;
    markSelfPush(iid, project.id);

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startDate = input.startDate ? new Date(input.startDate) : today;

    const created = await prisma.$transaction(async (tx) => {
      const wp = await tx.workPackage.create({
        data: {
          projectId: project.id,
          gitlabIssueIid: iid,
          startDate,
          endDate: input.endDate ? new Date(input.endDate) : fallbackEnd(startDate),
          isUnscheduled: !input.startDate,
          storyPoints: input.storyPoints,
          titleCache: input.title,
          descriptionCache: description,
          stateCache: 'opened',
          labelsCache: labels.map((name) => ({ name })),
          assigneesCache: gitlabAssignees(issue.assignees),
        },
        select: { id: true },
      });
      await tx.auditLog.create({
        data: {
          userId: session.user.id,
          action: 'work_package.create',
          entityType: 'WorkPackage',
          entityId: wp.id,
          after: { title: input.title, gitlabIssueIid: iid, story: true },
        },
      });
      return wp;
    });

    revalidateProject(project.id);
    return { ok: true, workPackageId: created.id, gitlabIssueIid: iid };
  } catch (err) {
    return failure(err, { projectId }, 'Story konnte nicht angelegt werden');
  }
}

export async function updateStoryAction(
  workPackageId: string,
  rawInput: StoryInput,
): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: 'Nicht angemeldet' };

  const parsed = StoryInputSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  const input = parsed.data;

  const wp = await prisma.workPackage.findFirst({
    where: { id: workPackageId, deletedAt: null },
    select: {
      gitlabIssueIid: true,
      titleCache: true,
      descriptionCache: true,
      labelsCache: true,
      startDate: true,
      endDate: true,
      isUnscheduled: true,
      storyPoints: true,
      project: { select: { id: true, gitlabProjectId: true } },
    },
  });
  if (!wp) return { ok: false, error: 'Story nicht gefunden' };

  const names = labelNames(wp.labelsCache);
  if (!isStory(names)) return { ok: false, error: 'Dieses Issue ist keine User Story' };

  // Text nur neu aufbauen, wenn er sich wirklich ändert — sonst bleibt die
  // Description in GitLab Zeichen für Zeichen, wie sie war (AGENTS.md Regel 6).
  const oldText = stripGanttMeta(wp.descriptionCache);
  const oldFields = parseStoryDescription(oldText);
  const newFields = {
    role: input.role,
    goal: input.goal,
    benefit: input.benefit,
    criteria: mergeCriteria(input.criteria, oldFields.criteria),
    dod: mergeCriteria(input.dod, oldFields.dod),
    notes: input.notes.trim(),
  };
  const textChanged =
    buildStoryDescription(newFields) !== buildStoryDescription(oldFields);
  const text = textChanged ? buildStoryDescription(newFields) : oldText;

  // Unbekannte Meta-Felder (Baseline, Dependencies, …) bleiben durch den Spread erhalten.
  const meta: GanttMeta = { ...(parseGanttMeta(wp.descriptionCache) ?? {}) };
  if (input.startDate) meta.start_date = input.startDate;
  else delete meta.start_date;
  if (input.storyPoints !== null) meta.story_points = input.storyPoints;
  else delete meta.story_points;
  const description = serializeGanttMeta(text, meta);

  const sprintError = await sprintChangeError(wp.project.id, sprintNumberOf(names), input.sprintNumber);
  if (sprintError) return { ok: false, error: sprintError };
  const sprintChange = planSprintLabels(names, input.sprintNumber);

  const wanted = input.labels.filter((l) => !isReservedLabel(l));
  const current = names.filter((l) => !isReservedLabel(l));
  const addLabels = [...wanted.filter((l) => !current.includes(l)), ...sprintChange.add];
  const removeLabels = [...current.filter((l) => !wanted.includes(l)), ...sprintChange.remove];

  const payload: Record<string, unknown> = { assigneeIds: input.assigneeIds };
  if (input.title !== wp.titleCache) payload.title = input.title;
  if (description !== (wp.descriptionCache ?? '')) payload.description = description;
  if (addLabels.length > 0) payload.addLabels = addLabels.join(',');
  if (removeLabels.length > 0) payload.removeLabels = removeLabels.join(',');
  // Ein leerer String löscht das Fälligkeitsdatum in GitLab.
  if (input.endDate) {
    if (wp.isUnscheduled || input.endDate !== isoDate(wp.endDate)) payload.dueDate = input.endDate;
  } else if (!wp.isUnscheduled) {
    payload.dueDate = '';
  }

  try {
    const client = await getGitlabClientForUser(session.user.id);
    markSelfPush(wp.gitlabIssueIid, wp.project.id);
    const issue = (await client.Issues.edit(
      wp.project.gitlabProjectId,
      wp.gitlabIssueIid,
      payload,
    )) as unknown as { labels?: unknown; assignees?: unknown };

    const startDate = input.startDate ? new Date(input.startDate) : wp.startDate;
    await prisma.$transaction(async (tx) => {
      await tx.workPackage.update({
        where: { id: workPackageId },
        data: {
          titleCache: input.title,
          descriptionCache: description,
          storyPoints: input.storyPoints,
          isUnscheduled: !input.startDate,
          startDate,
          endDate: input.endDate ? new Date(input.endDate) : fallbackEnd(startDate),
          labelsCache: (Array.isArray(issue.labels)
            ? labelNames(issue.labels)
            : names.filter((n) => !removeLabels.includes(n)).concat(addLabels)
          ).map((name) => ({ name })),
          assigneesCache: gitlabAssignees(issue.assignees),
          lastSyncedAt: new Date(),
        },
      });
      await tx.auditLog.create({
        data: {
          userId: session.user.id,
          action: 'work_package.update',
          entityType: 'WorkPackage',
          entityId: workPackageId,
          before: { title: wp.titleCache, storyPoints: wp.storyPoints },
          after: { title: input.title, storyPoints: input.storyPoints },
        },
      });
    });

    revalidateProject(wp.project.id);
    return { ok: true };
  } catch (err) {
    return failure(err, { workPackageId }, 'Story konnte nicht gespeichert werden');
  }
}

/**
 * Hakt einen Punkt der DoD oder ein Akzeptanzkriterium ab (oder wieder auf).
 * Liest die Description frisch aus GitLab, damit dort gerade gesetzte Häkchen
 * nicht verloren gehen. Der Punkt wird über seinen Text gefunden.
 */
export async function checkStoryItemAction(
  workPackageId: string,
  list: 'criteria' | 'dod',
  text: string,
  done: boolean,
): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: 'Nicht angemeldet' };
  if (list !== 'criteria' && list !== 'dod') return { ok: false, error: 'Unbekannte Liste' };

  const wp = await prisma.workPackage.findFirst({
    where: { id: workPackageId, deletedAt: null },
    select: { gitlabIssueIid: true, labelsCache: true, project: { select: { id: true, gitlabProjectId: true } } },
  });
  if (!wp) return { ok: false, error: 'Story nicht gefunden' };
  if (!isStory(labelNames(wp.labelsCache))) return { ok: false, error: 'Dieses Issue ist keine User Story' };

  try {
    const client = await getGitlabClientForUser(session.user.id);
    const issue = (await client.Issues.show(wp.gitlabIssueIid, {
      projectId: wp.project.gitlabProjectId,
    })) as unknown as { description: string | null };
    const fields = parseStoryDescription(stripGanttMeta(issue.description));
    if (!fields[list].some((c) => c.text === text)) {
      return { ok: false, error: 'Diesen Punkt gibt es in der Story nicht mehr. Bitte neu laden.' };
    }
    fields[list] = fields[list].map((c) => (c.text === text ? { ...c, done } : c));
    const description = serializeGanttMeta(buildStoryDescription(fields), parseGanttMeta(issue.description) ?? {});
    if (description !== (issue.description ?? '')) {
      markSelfPush(wp.gitlabIssueIid, wp.project.id);
      await client.Issues.edit(wp.project.gitlabProjectId, wp.gitlabIssueIid, { description });
    }
    await prisma.$transaction(async (tx) => {
      await tx.workPackage.update({
        where: { id: workPackageId },
        data: { descriptionCache: description, lastSyncedAt: new Date() },
      });
      await tx.auditLog.create({
        data: {
          userId: session.user.id,
          action: 'work_package.update',
          entityType: 'WorkPackage',
          entityId: workPackageId,
          after: { [list]: text, done },
        },
      });
    });
    revalidateProject(wp.project.id);
    return { ok: true };
  } catch (err) {
    return failure(err, { workPackageId, list }, 'Punkt konnte nicht abgehakt werden');
  }
}

/** Knopf „Mit GitLab abgleichen“: MRs frisch holen, DoD-Automatik anwenden. */
export async function refreshStoryDodAction(
  workPackageId: string,
): Promise<ActionResult<{ dod: StoryCriterion[]; criteria: StoryCriterion[] }>> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: 'Nicht angemeldet' };
  const wp = await prisma.workPackage.findFirst({
    where: { id: workPackageId, deletedAt: null },
    select: { labelsCache: true, project: { select: { id: true, gitlabProjectId: true } } },
  });
  if (!wp) return { ok: false, error: 'Story nicht gefunden' };
  if (!isStory(labelNames(wp.labelsCache))) return { ok: false, error: 'Dieses Issue ist keine User Story' };
  try {
    const client = await getGitlabClientForUser(session.user.id);
    await refreshStoryDod(client, wp.project.gitlabProjectId, workPackageId);
    const fresh = await prisma.workPackage.findUniqueOrThrow({
      where: { id: workPackageId },
      select: { descriptionCache: true },
    });
    const { dod, criteria } = parseStoryDescription(stripGanttMeta(fresh.descriptionCache));
    revalidateProject(wp.project.id);
    return { ok: true, dod, criteria };
  } catch (err) {
    return failure(err, { workPackageId }, 'Abgleich mit GitLab fehlgeschlagen');
  }
}

// ─── WIP-Limits ──────────────────────────────────────────────────────────────

export async function updateWipLimitAction(
  projectId: string,
  column: BoardColumnId,
  limit: number | null,
): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: 'Nicht angemeldet' };
  const result = await setWipLimit({ userId: session.user.id }, projectId, column, limit);
  return result.ok ? { ok: true } : result;
}
