// Static checks on the generated workflows (hubspot-intake/n8n/workflows/*.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows');
const files = readdirSync(dir).filter((f) => f.endsWith('.json'));

const expressions = (value, out = []) => {
  if (typeof value === 'string' && value.startsWith('=')) {
    for (const m of value.matchAll(/\{\{([\s\S]*?)\}\}/g)) out.push(m[1]);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) expressions(v, out);
  }
  return out;
};

test('all seven workflows are generated', () => {
  assert.deepEqual(files.sort(), ['0-errors.json', '1-capture-email.json', '2-website-form.json', '2b-demo-form.json', '3-process.json', '4-deliver.json', '5-monitor.json']);
});

for (const file of files) {
  const wf = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const names = new Set(wf.nodes.map((n) => n.name));

  test(`${file}: links point to existing nodes, no duplicate names or ids, nothing left unconnected`, () => {
    assert.equal(names.size, wf.nodes.length);
    assert.equal(new Set(wf.nodes.map((n) => n.id)).size, wf.nodes.length);
    const targets = new Set();
    for (const [from, c] of Object.entries(wf.connections)) {
      assert.ok(names.has(from), `unknown node ${from}`);
      for (const out of c.main) for (const link of out) { assert.ok(names.has(link.node), `${from} → ${link.node}`); targets.add(link.node); }
    }
    for (const n of wf.nodes) {
      const isTrigger = /Trigger$|webhook$/i.test(n.type);
      assert.ok(isTrigger || targets.has(n.name), `${n.name} has no input`);
    }
  });

  test(`${file}: Code nodes are valid JavaScript`, () => {
    for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.code')) {
      assert.doesNotThrow(() => new vm.Script(`(async function(){\n${n.parameters.jsCode}\n})`), n.name);
    }
  });

  test(`${file}: expressions are valid and $('Node') references exist`, () => {
    for (const n of wf.nodes) {
      for (const expr of expressions(n.parameters)) {
        assert.doesNotThrow(() => new vm.Script(`(${expr})`), `${n.name}: ${expr}`);
      }
      for (const m of JSON.stringify(n.parameters).matchAll(/\$\(\\?['"]([^'"\\]+)\\?['"]\)/g)) {
        assert.ok(names.has(m[1]), `${n.name} refers to unknown node «${m[1]}»`);
      }
    }
  });

  test(`${file}: Postgres nodes use independent batching and as many parameters as $N`, () => {
    for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.postgres')) {
      assert.equal(n.parameters.options.queryBatching, 'independently', n.name);
      const maxN = Math.max(0, ...[...n.parameters.query.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      const repl = n.parameters.options.queryReplacement;
      const count = repl ? repl.split(' ?? null').length - 1 : 0;
      assert.equal(count, maxN, `${n.name}: ${maxN} placeholders, ${count} parameters`);
      assert.ok(/intake\./.test(n.parameters.query), `${n.name} uses the intake API`);
      assert.doesNotMatch(n.parameters.query, /\b(insert|update|delete)\b/i, `${n.name}: n8n only calls functions`);
    }
  });

  test(`${file}: every external call uses a stored credential (no secret in the workflow)`, () => {
    for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.httpRequest')) {
      assert.equal(n.parameters.authentication, 'predefinedCredentialType', n.name);
      assert.ok(n.credentials && Object.keys(n.credentials).length === 1, `${n.name} has a credential`);
    }
    assert.doesNotMatch(JSON.stringify(wf), /sk-[A-Za-z0-9]{20}|xox[bp]-|pat-[a-z0-9]{2}-/);
  });

  // n8n decides which fields of a node exist from switches like «Send Body» BEFORE evaluating
  // expressions. A switch written as an expression hides its fields: the request then goes out
  // without body or query (HubSpot: «The request body may not be null»).
  test(`${file}: HTTP switches that show other fields are plain true/false, never expressions`, () => {
    for (const n of wf.nodes.filter((x) => x.type === 'n8n-nodes-base.httpRequest')) {
      for (const key of ['sendBody', 'sendQuery', 'sendHeaders']) {
        if (key in n.parameters) assert.equal(typeof n.parameters[key], 'boolean', `${n.name}: ${key} = ${JSON.stringify(n.parameters[key])}`);
      }
      if (n.parameters.sendBody) assert.ok(n.parameters.jsonBody || n.parameters.bodyParameters, `${n.name}: body switched on but empty`);
    }
  });
}

test('the website webhook requires the shared secret header and answers only after storing', () => {
  const wf = JSON.parse(readFileSync(join(dir, '2-website-form.json'), 'utf8'));
  const hook = wf.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
  assert.equal(hook.parameters.authentication, 'headerAuth');
  assert.equal(hook.parameters.responseMode, 'responseNode');
  assert.deepEqual(wf.connections['Save raw event'].main.map((o) => o.map((l) => l.node)), [['Respond 200'], ['Respond 500']]);
});

test('the deliver loop: every service response is checkpointed before the next step', () => {
  const wf = JSON.parse(readFileSync(join(dir, '4-deliver.json'), 'utf8'));
  for (const s of ['hubspot', 'openai', 'gmail', 'slack']) {
    assert.deepEqual(wf.connections[`Attach ${s} response`].main[0].map((l) => l.node), ['Save checkpoint']);
  }
  assert.deepEqual(wf.connections['Continue'].main[0].map((l) => l.node), ['Step']);
});

test('the deliver loop: GET requests go to a call without body, all others to a call with body', () => {
  const wf = JSON.parse(readFileSync(join(dir, '4-deliver.json'), 'utf8'));
  const node = (name) => wf.nodes.find((n) => n.name === name);
  const route = (name, request) => {
    const fn = new Function('$input', node(name).parameters.jsCode);
    return fn({ all: () => [{ json: { type: 'request', request } }] }).length === 1;
  };
  for (const s of ['hubspot', 'openai', 'gmail', 'slack']) {
    for (const method of ['GET', 'POST', 'PATCH']) {
      const req = { service: s, method, url: 'https://x' };
      const withBody = route(`Only ${s}`, req);
      const withoutBody = Boolean(node(`Only ${s} GET`)) && route(`Only ${s} GET`, req);
      assert.equal(withBody, method !== 'GET', `${s} ${method} → call with body`);
      assert.equal(withoutBody, method === 'GET' && Boolean(node(`Only ${s} GET`)), `${s} ${method} → call without body`);
    }
    assert.equal(node(`Call ${s}`).parameters.sendBody, true, `Call ${s}`);
    assert.equal(node(`Call ${s}`).parameters.sendQuery, true, `Call ${s}`);
  }
  for (const s of ['hubspot', 'gmail']) {
    assert.equal(node(`Call ${s} GET`).parameters.sendBody, false, `Call ${s} GET`);
    assert.equal(node(`Call ${s} GET`).parameters.sendQuery, true, `Call ${s} GET`);
    assert.deepEqual(wf.connections[`Attach ${s} GET response`].main[0].map((l) => l.node), ['Save checkpoint']);
  }
});
