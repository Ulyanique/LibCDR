import test from 'node:test';
import assert from 'node:assert/strict';
import { listNode, serializeRiff, walkRiff } from '../src/index.js';
import { outsidePageBranches } from '../../tools/riff-outside-pages.mjs';

const list = (form, children = []) => listNode('LIST', children, form);

test('outside-page inventory records outer branches and excludes pages', () => {
  const root = walkRiff(serializeRiff(listNode('RIFF', [
    list('doc', [
      list('clpt', [list('grp', [list('obj'), list('obj')]), list('obj')]),
      list('page', [list('gobj', [list('obj')])]),
    ]),
  ], 'CDRT')));
  const branches = outsidePageBranches(root);
  assert.equal(branches.length, 2);
  assert.deepEqual(branches.map((branch) => branch.form), ['grp', 'obj']);
  assert.deepEqual(branches.map((branch) => branch.descendantLists), [2, 0]);
  assert.deepEqual(branches[0].ancestors.map((ancestor) => ancestor.form), ['CDRT', 'doc', 'clpt']);
  assert.ok(branches.every((branch) => Number.isInteger(branch.offset)));
});
