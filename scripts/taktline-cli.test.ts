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

type FakeIssue = { iid: number; state: string; labels: string[]; issue_type?: string };

const CLI = join(import.meta.dirname, 'taktline-cli.ts');
// Leeres Home, damit keine echte ~/.config/taktline/agent.env mitliest.
const HOME = mkdtempSync(join(tmpdir(), 'taktline-cli-test-'));

let server: Server;
let baseUrl: string;
let issues: FakeIssue[];
let wipLimits: Record<string, number>;
let taskParents: Map<number, number | null>;
let edits: Array<{ iid: number; body: Record<string, unknown> }>;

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
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const one = url.pathname.match(/^\/api\/v4\/projects\/[^/]+\/issues\/(\d+)$/);
    if (url.pathname === '/api/agent/project') return json(200, { project: 'gruppe/projekt', wipLimits });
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
      const { variables } = (await readBody(req)) as { variables: { iids: string[] } };
      const nodes = variables.iids.map((iid) => {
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
  issues = [];
  wipLimits = {};
  taskParents = new Map();
  edits = [];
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
