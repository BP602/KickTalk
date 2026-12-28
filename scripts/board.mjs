#!/usr/bin/env node
// Reads and updates single cards on the project board without downloading all of it.
//   node scripts/board.mjs find <words...>            cards whose title has every word: id, status, title
//   node scripts/board.mjs show <id | exact title>    one card in full
//   node scripts/board.mjs status <id | exact title> <status>
//   node scripts/board.mjs body <id | exact title> <file>   replaces the body of a draft card
// Titles come from an index of ids and titles in .scratch, refreshed when a lookup finds nothing and at most ten minutes
// old. Card contents are always read live, and a write first checks that the card still has the title it was found by.
// Uses the gh login named in AGENTS.md. For a full audit use `gh project item-list --limit 500`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OWNER = 'BP602';
const NUMBER = 1;
const MAX_AGE = 10 * 60_000;
const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.scratch', 'board-index.json');

function graphql(query, variables = {}) {
  // Through stdin, so card text never shows up in the process list.
  const input = JSON.stringify({ query, variables });
  const env = { ...process.env, GIT_IDENTITY_ACCOUNT: process.env.GIT_IDENTITY_ACCOUNT || 'bp602' };
  return JSON.parse(execFileSync('gh', ['api', 'graphql', '--input', '-'], { input, env, encoding: 'utf8', maxBuffer: 1 << 26 })).data;
}

const STATUS = 'fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }';
const TITLE = 'content { ... on DraftIssue { title } ... on Issue { title } ... on PullRequest { title } }';

function refresh() {
  const index = { at: Date.now(), items: [] };
  for (let cursor = null; ;) {
    const { projectV2 } = graphql(`query($owner: String!, $number: Int!, $cursor: String) { user(login: $owner) { projectV2(number: $number) {
      id field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } }
      items(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id isArchived ${STATUS} ${TITLE} } } } } }`,
    { owner: OWNER, number: NUMBER, cursor }).user;
    index.project = projectV2.id;
    index.statusField = projectV2.field;
    for (const { id, isArchived, fieldValueByName, content } of projectV2.items.nodes) {
      if (!isArchived) index.items.push({ id, status: fieldValueByName?.name ?? 'No status', title: content?.title ?? '' });
    }
    if (!projectV2.items.pageInfo.hasNextPage) break;
    cursor = projectV2.items.pageInfo.endCursor;
  }
  mkdirSync(path.dirname(INDEX), { recursive: true });
  writeFileSync(INDEX, JSON.stringify(index));
  return index;
}

function readIndex() {
  try {
    const index = JSON.parse(readFileSync(INDEX, 'utf8'));
    if (Date.now() - index.at < MAX_AGE) return index;
  } catch { /* missing or unreadable: build it */ }
  return refresh();
}

// The first lookup may use an index that predates the card, so nothing found means look again in a fresh one.
function lookup(select) {
  const index = readIndex();
  const found = select(index.items);
  return found.length ? found : select(refresh().items);
}

function card(key) {
  let id = key;
  if (!key.startsWith('PVTI_')) {
    const matches = lookup(items => items.filter(item => item.title === key));
    if (matches.length !== 1) throw new Error(`${matches.length} cards are titled "${key}"; use an id from: board.mjs find`);
    ({ id } = matches[0]);
  }
  const { node } = graphql(`query($id: ID!) { node(id: $id) { ... on ProjectV2Item { id isArchived ${STATUS}
    content { __typename ... on DraftIssue { id title body } ... on Issue { title body url } ... on PullRequest { title body url } } } } }`, { id });
  if (!node?.content) throw new Error(`no card with id ${id}`);
  if (id !== key && node.content.title !== key) throw new Error(`the card was renamed to "${node.content.title}"; look it up again`);
  return node;
}

function writable(key) {
  const found = card(key);
  if (found.isArchived) throw new Error(`"${found.content.title}" is archived`);
  return found;
}

const commands = {
  find(...words) {
    const wanted = words.map(word => word.toLowerCase());
    const matches = lookup(items => items.filter(({ title }) => wanted.every(word => title.toLowerCase().includes(word))));
    for (const { id, status, title } of matches) console.log(`${id}\t${status}\t${title}`);
    if (!matches.length) process.exitCode = 1;
  },
  show(key) {
    const { id, isArchived, fieldValueByName, content } = card(key);
    console.log(`${content.title}\n${id} · ${fieldValueByName?.name ?? 'No status'}${isArchived ? ' · archived' : ''}${content.url ? ` · ${content.url}` : ''}\n\n${content.body}`);
  },
  status(key, name) {
    const { id, content } = writable(key);
    const index = readIndex();
    const option = index.statusField.options.find(candidate => candidate.name.toLowerCase() === name?.toLowerCase());
    if (!option) throw new Error(`unknown status "${name}"; use one of: ${index.statusField.options.map(({ name }) => name).join(', ')}`);
    graphql(`mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: {
      projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }`,
    { project: index.project, item: id, field: index.statusField.id, option: option.id });
    const entry = index.items.find(item => item.id === id);
    if (entry) {
      entry.status = option.name;
      writeFileSync(INDEX, JSON.stringify(index));
    }
    console.log(`${option.name}: ${content.title}`);
  },
  body(key, file) {
    const { content } = writable(key);
    if (content.__typename !== 'DraftIssue') throw new Error('only draft cards can be edited here');
    graphql('mutation($id: ID!, $body: String!) { updateProjectV2DraftIssue(input: { draftIssueId: $id, body: $body }) { draftIssue { id } } }',
      { id: content.id, body: readFileSync(file, 'utf8') });
    console.log(`updated: ${content.title}`);
  },
};

const [command, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, command ?? '') || !args.length) {
  console.error('usage: node scripts/board.mjs find <words...> | show <card> | status <card> <status> | body <card> <file>');
  process.exit(2);
}
try {
  commands[command](...args);
} catch (error) {
  console.error(`board: ${error.stderr || error.message}`);
  process.exitCode = 1;
}
