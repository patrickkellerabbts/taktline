/**
 * Tests der CLI gegen einen nachgebauten GitLab- und Taktline-Server.
 * Die CLI läuft als eigener Prozess, so wie ein Agent sie aufruft.
 *
 * Aufruf: npm test
 */
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

type FakeIssue = { iid: number; state: string; labels: string[]; issue_type?: string; description?: string };

const CLI = join(import.meta.dirname, 'taktline-cli.ts');
// Leeres Home, damit keine echte ~/.config/taktline/agent.env mitliest.
const HOME = mkdtempSync(join(tmpdir(), 'taktline-cli-test-'));

let server: Server;
let baseUrl: string;
let issues: FakeIssue[];
let wipLimits: Record<string, number>;
let taskParents: Map<number, number | null>;
let storyChildren: Map<number, Array<{ iid: number; title: string; state: 'OPEN' | 'CLOSED' }>>;
let edits: Array<{ iid: number; body: Record<string, unknown> }>;
let created: Array<Record<string, unknown>>;
let notes: Array<{ iid: number; body: string }>;
let agentPosts: Array<Record<string, unknown>>;
// Stand, den der nachgebaute Taktline-Server meldet (wie X-Taktline-Build in next.config.ts).
let serverBuild: string | null;

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

function issueJson(issue: FakeIssue) {
  return { title: `Issue ${issue.iid}`, description: '', due_date: null, issue_type: 'issue', ...issue };
}

before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, body: unknown) => {
      const build = url.pathname.startsWith('/api/agent/') && serverBuild ? { 'X-Taktline-Build': serverBuild } : {};
      res.writeHead(status, { 'Content-Type': 'application/json', ...build });
      res.end(JSON.stringify(body));
    };
    const one = url.pathname.match(/^\/api\/v4\/projects\/[^/]+\/issues\/(\d+)$/);
    const note = url.pathname.match(/^\/api\/v4\/projects\/[^/]+\/issues\/(\d+)\/notes$/);
    if (note && req.method === 'POST') {
      notes.push({ iid: Number(note[1]), body: String((await readBody(req)).body) });
      return json(201, { id: 1 });
    }
    if (url.pathname === '/api/agent/version') return json(200, { build: serverBuild ?? 'unknown' });
    if (url.pathname === '/api/agent/project' && req.method === 'POST') {
      const body = await readBody(req);
      agentPosts.push(body);
      // Wie der Server: belegte DoD-Zeilen abhaken (hier: alle mit "Merge Request").
      const issue = issues.find((i) => i.iid === body.iid);
      if (body.action === 'dod-refresh' && issue?.description) {
        issue.description = issue.description.replace(/- \[ \] (.*Merge Request.*)/g, '- [x] $1');
      }
      return json(200, { project: 'gruppe/projekt', action: body.action });
    }
    if (url.pathname === '/api/agent/project') return json(200, { project: 'gruppe/projekt', wipLimits });
    if (url.pathname.match(/^\/api\/v4\/projects\/[^/]+\/issues$/) && req.method === 'POST') {
      const body = await readBody(req);
      created.push(body);
      return json(201, issueJson({ iid: 100, state: 'opened', labels: String(body.labels ?? '').split(','), description: String(body.description) }));
    }
    if (url.pathname.match(/^\/api\/v4\/projects\/[^/]+\/issues$/)) {
      const state = url.searchParams.get('state');
      return json(200, issues.filter((i) => !state || i.state === state).map(issueJson));
    }
    if (one && req.method === 'GET') {
      const issue = issues.find((i) => i.iid === Number(one[1]));
      return issue ? json(200, issueJson(issue)) : json(404, { message: '404 Not found' });
    }
    if (one && req.method === 'PUT') {
      const body = await readBody(req);
      edits.push({ iid: Number(one[1]), body });
      return json(200, issueJson(issues.find((i) => i.iid === Number(one[1]))!));
    }
    if (url.pathname === '/api/graphql') {
      const { variables } = (await readBody(req)) as { variables: { iids?: string[]; iid?: string } };
      if (variables.iid) {
        const children = (storyChildren.get(Number(variables.iid)) ?? []).map((t) => ({
          iid: String(t.iid),
          title: t.title,
          state: t.state,
          workItemType: { name: 'Task' },
          widgets: [],
        }));
        return json(200, { data: { project: { workItems: { nodes: [{ widgets: [{ type: 'HIERARCHY', children: { nodes: children } }] }] } } } });
      }
      const nodes = (variables.iids ?? []).map((iid) => {
        const parent = taskParents.get(Number(iid)) ?? null;
        return { iid, widgets: [{ type: 'HIERARCHY', parent: parent === null ? null : { iid: String(parent) } }] };
      });
      return json(200, { data: { project: { workItems: { nodes } } } });
    }
    json(404, { message: `unbekannt: ${req.method} ${url.pathname}` });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((done) => server.close(() => done())));

beforeEach(() => {
  serverBuild = null;
  issues = [];
  wipLimits = {};
  taskParents = new Map();
  storyChildren = new Map();
  edits = [];
  created = [];
  notes = [];
  agentPosts = [];
});

function cli(args: string[], env: Record<string, string | undefined> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        encoding: 'utf8',
        env: {
          NODE_ENV: 'test',
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME,
          USERPROFILE: HOME,
          GITLAB_URL: baseUrl,
          GITLAB_TOKEN: 'test-token',
          GITLAB_PROJECT: 'gruppe/projekt',
          TAKTLINE_URL: baseUrl,
          ...env,
        },
      },
      (err, stdout, stderr) => done({ code: err ? Number(err.code ?? 1) : 0, stdout, stderr }),
    );
  });
}

const doing = (iid: number, extra: Partial<FakeIssue> = {}): FakeIssue => ({ iid, state: 'opened', labels: ['board::doing'], ...extra });
const todo = (iid: number, extra: Partial<FakeIssue> = {}): FakeIssue => ({ iid, state: 'opened', labels: ['board::todo'], ...extra });

describe('move prüft WIP-Limits', () => {
  it('bricht ab, wenn das Limit erreicht ist', async () => {
    issues = [doing(1), doing(2, { labels: ['board::doing', 'type::story'] }), todo(3)];
    wipLimits = { doing: 2 };
    const result = await cli(['move', '3', 'doing']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /WIP-Limit in „In Arbeit“ erreicht \(2\/2\)/);
    assert.match(result.stderr, /--over-limit/);
    assert.equal(edits.length, 0);
  });

  it('verschiebt mit --over-limit und warnt trotzdem', async () => {
    issues = [doing(1), doing(2), todo(3)];
    wipLimits = { doing: 2 };
    const result = await cli(['move', '3', 'doing', '--over-limit']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /WIP-Limit in „In Arbeit“ überschritten \(3\/2\)/);
    assert.deepEqual(edits, [{ iid: 3, body: { add_labels: 'board::doing', remove_labels: 'board::todo' } }]);
  });

  it('verschiebt ohne Limit', async () => {
    issues = [doing(1), doing(2), todo(3)];
    const result = await cli(['move', '3', 'doing']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(edits.length, 1);
  });

  it('verschiebt unter dem Limit und zeigt die Prüfung bei --dry-run', async () => {
    issues = [doing(1), todo(3)];
    wipLimits = { doing: 2 };
    const result = await cli(['move', '3', 'doing', '--dry-run']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).wip, { column: 'doing', cards: 2, limit: 2 });
    assert.equal(edits.length, 0);
  });

  it('prüft beim Task einer Story kein Limit', async () => {
    issues = [doing(1), doing(2), todo(10, { issue_type: 'task' })];
    taskParents.set(10, 5);
    wipLimits = { doing: 2 };
    const result = await cli(['move', '10', 'doing']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(edits.length, 1);
  });

  it('zählt Tasks einer Story und Summary-Tasks nicht mit, verwaiste Tasks schon', async () => {
    issues = [
      doing(1),
      doing(10, { issue_type: 'task' }),
      doing(11, { issue_type: 'task' }),
      doing(12, { labels: ['board::doing', 'gantt::summary'] }),
      todo(3),
    ];
    taskParents.set(10, 5).set(11, null);
    wipLimits = { doing: 3 };
    const result = await cli(['move', '3', 'doing', '--dry-run']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).wip, { column: 'doing', cards: 3, limit: 3 });
  });

  it('arbeitet ohne TAKTLINE_URL mit einem Hinweis weiter', async () => {
    issues = [doing(1), doing(2), todo(3)];
    wipLimits = { doing: 2 };
    const result = await cli(['move', '3', 'doing'], { TAKTLINE_URL: undefined });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /TAKTLINE_URL fehlt/);
    assert.equal(edits.length, 1);
  });

  it('arbeitet weiter, wenn Taktline nicht antwortet', async () => {
    issues = [doing(1), doing(2), todo(3)];
    wipLimits = { doing: 2 };
    const result = await cli(['move', '3', 'doing'], { TAKTLINE_URL: 'http://127.0.0.1:1' });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /WIP-Limits nicht lesbar/);
    assert.equal(edits.length, 1);
  });

  it('prüft nicht, wenn die Karte schon in der Spalte liegt', async () => {
    issues = [doing(1), doing(2), doing(3)];
    wipLimits = { doing: 2 };
    const result = await cli(['move', '3', 'doing']);
    assert.equal(result.code, 0, result.stderr);
  });
});

const storyText = (dod: string) =>
  `**Als** Spielleiterin **möchte ich** eine Runde starten.\n\n### Akzeptanzkriterien\n\n- [x] Startknopf vorhanden\n\n### Definition of Done\n\n${dod}`;
const story = (iid: number, dod: string, extra: Partial<FakeIssue> = {}): FakeIssue => ({
  iid,
  state: 'opened',
  labels: ['type::story', 'board::review'],
  description: storyText(dod),
  ...extra,
});

describe('Definition of Done pro Story', () => {
  it('legt eine Story mit eigener DoD an', async () => {
    const result = await cli(['create', '--story', '--title', 'Runde starten', '--dod', 'Code fertig', '--dod', 'Unit-Tests grün']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(String(created[0].description), /### Definition of Done\n\n- \[ \] Code fertig\n- \[ \] Unit-Tests grün/);
  });

  it('hakt einen Punkt der DoD ab', async () => {
    issues = [story(42, '- [x] Code fertig\n- [ ] Review im Merge Request')];
    const result = await cli(['check', '42', 'dod', '2']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(String(edits[0].body.description), /- \[x\] Code fertig\n- \[x\] Review im Merge Request/);
  });

  it('ersetzt die DoD mit update und lässt Abgehaktes abgehakt', async () => {
    issues = [story(42, '- [x] Code fertig\n- [ ] Review im Merge Request')];
    const result = await cli(['update', '42', '--dod', 'Code fertig', '--dod', 'Doku nachgeführt']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(String(edits[0].body.description), /- \[x\] Code fertig\n- \[ \] Doku nachgeführt\n*$/);
  });

  it('sperrt Done, solange DoD oder Tasks offen sind', async () => {
    issues = [story(42, '- [x] Code fertig\n- [ ] Review durch P. Keller')];
    storyChildren.set(42, [{ iid: 50, title: 'Endpunkt bauen', state: 'OPEN' }]);
    const result = await cli(['move', '42', 'done']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /DoD: Review durch P. Keller; Task #50: Endpunkt bauen/);
    assert.match(result.stderr, /--reason/);
    assert.equal(edits.length, 0);
  });

  it('verschiebt mit --reason nach Done und hält die Begründung am Issue fest', async () => {
    issues = [story(42, '- [ ] Review durch P. Keller')];
    const result = await cli(['move', '42', 'done', '--reason', 'Doku-Story, Review entfällt']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(edits[0].body.state_event, 'close');
    assert.equal(notes.length, 1);
    assert.match(notes[0].body, /- DoD: Review durch P. Keller[\s\S]*Begründung:\*\* Doku-Story, Review entfällt/);
  });

  it('verschiebt eine fertige Story ohne Begründung', async () => {
    issues = [story(42, '- [x] Code fertig')];
    storyChildren.set(42, [{ iid: 50, title: 'Endpunkt bauen', state: 'CLOSED' }]);
    const result = await cli(['move', '42', 'done']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(edits.length, 1);
    assert.equal(notes.length, 0);
  });
});

describe('DoD-Bausteine und Automatik', () => {
  it('setzt Bausteine mit und ohne Automatik', async () => {
    const result = await cli(['dod-blocks-set', '--block', 'Code fertig', '--block', 'Review im Merge Request=mr-merged']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(agentPosts[0].blocks, [{ text: 'Code fertig' }, { text: 'Review im Merge Request', auto: 'mr-merged' }]);
  });

  it('gleicht vor Done mit Taktline ab und verschiebt, wenn die Automatik alles abhakt', async () => {
    issues = [story(42, '- [x] Code fertig\n- [ ] Review im Merge Request')];
    const result = await cli(['move', '42', 'done']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(agentPosts[0].action, 'dod-refresh');
    assert.equal(edits[0].body.state_event, 'close');
    assert.equal(notes.length, 0);
  });

  it('sperrt weiter, wenn der Abgleich nichts belegt', async () => {
    issues = [story(42, '- [ ] Doku nachgeführt')];
    const result = await cli(['move', '42', 'done']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /DoD: Doku nachgeführt/);
  });
});

describe('Hinweis auf eine veraltete CLI', () => {
  // Ein Aufruf, der die Agenten-API liest: move prüft das WIP-Limit über /api/agent/project.
  const moveWithLimit = (env: Record<string, string | undefined>) => {
    issues = [doing(1), todo(3)];
    wipLimits = { doing: 3 };
    return cli(['move', '3', 'doing', '--dry-run'], env);
  };

  it('weist hin, wenn der Server einen anderen Stand hat', async () => {
    serverBuild = 'f283b93';
    const result = await moveWithLimit({ TAKTLINE_CLI_BUILD: '1e46b43' });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Taktline läuft mit Stand f283b93, diese CLI ist von 1e46b43/);
    assert.match(result.stderr, /npm run skill:install/);
    // stdout bleibt reines JSON
    assert.equal(JSON.parse(result.stdout).dryRun, true);
  });

  it('schweigt bei gleichem Stand, auch wenn der Server den vollen SHA meldet', async () => {
    serverBuild = 'f283b93c0ffee1234567890abcdef1234567890a';
    const result = await moveWithLimit({ TAKTLINE_CLI_BUILD: 'f283b93' });
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /skill:install/);
  });

  it('schweigt bei lokalem Stand, aus dem Repo oder ohne SHA vom Server', async () => {
    for (const [cliBuild, build] of [
      ['1e46b43-dirty', 'f283b93'],
      [undefined, 'f283b93'],
      ['1e46b43', null],
      ['1e46b43', 'unknown'],
    ] as const) {
      serverBuild = build;
      const result = await moveWithLimit({ TAKTLINE_CLI_BUILD: cliBuild });
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /skill:install/, `CLI ${cliBuild}, Server ${build}`);
    }
  });

  it('version zeigt beide Stände', async () => {
    serverBuild = 'f283b93';
    const old = await cli(['version'], { TAKTLINE_CLI_BUILD: '1e46b43' });
    assert.equal(old.code, 0, old.stderr);
    const parsed = JSON.parse(old.stdout);
    assert.deepEqual({ cli: parsed.cli, server: parsed.server, current: parsed.current }, { cli: '1e46b43', server: 'f283b93', current: false });
    assert.match(parsed.hint, /skill:install/);

    const same = JSON.parse((await cli(['version'], { TAKTLINE_CLI_BUILD: 'f283b93' })).stdout);
    assert.equal(same.current, true);
    assert.equal(same.hint, undefined);

    const dev = JSON.parse((await cli(['version'])).stdout);
    assert.deepEqual({ cli: dev.cli, current: dev.current }, { cli: 'dev', current: null });
  });

  it('version ohne erreichbaren Server', async () => {
    const result = await cli(['version'], { TAKTLINE_CLI_BUILD: '1e46b43', TAKTLINE_URL: 'http://127.0.0.1:1' });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { cli: '1e46b43', server: null, current: null });
  });
});
