import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

type EditorField = {
  attr: string;
  onChange?: { alsoDependsOn: string[]; ignoreOwnChanges: boolean; calculateFunc: string };
  dependsOnStates?: { catalog: string };
};

const fields: EditorField[] = JSON.parse(readFileSync('admin/jsonConfig.json', 'utf8')).items.customRecipes.items;

test('switching a guided drink to JSON uses only the current row and base drink', () => {
  const change = fields.find(field => field.attr === 'recipe')?.onChange;
  assert(change);
  assert.deepEqual(change.alsoDependsOn, ['useJson']);
  assert.equal(change.ignoreOwnChanges, true);
  const toggle = (data: Record<string, unknown>) =>
    runInNewContext(`(() => { ${change.calculateFunc} })()`, { data }) as string | null;
  const first = {
    useJson: true, recipe: null, productCode: '5', strength: '5:4', water: '5:70',
    milkAmount: '5:6', milkFoam: '5:5', bypass: 'default', grindLevel: '2:1',
  };
  const generated = toggle(first)!;
  assert.deepEqual(JSON.parse(generated), {
    productCode: 5, strength: 4, water: 70, milkAmount: 6, milkFoam: 5,
  });
  assert.deepEqual(JSON.parse(toggle({
    useJson: true, productCode: '2', grindLevel: '2:5', milkFoam: '2:0',
    temperature: '2:high', preselections: '2:extra+coldbrew',
  })!), { productCode: 2, grindLevel: 5, milkFoam: 0, temperature: 'high', preselections: ['extra', 'coldbrew'] });
  const manual = '{"productCode":5,"water":80}';
  assert.equal(toggle({ ...first, recipe: manual }), manual);
  assert.equal(toggle({ ...first, useJson: false, recipe: manual }), manual);
  assert.equal(toggle({ ...first, useJson: false, recipe: generated }), null);
  assert.equal(toggle({ useJson: true, recipe: null }), null);
});

test('guided overrides read the catalog JSON state', () => {
  const overrides = fields.filter(field => field.dependsOnStates);
  assert.equal(overrides.length, 13);
  for (const field of overrides) assert.equal(field.dependsOnStates?.catalog, '.products.catalogData');
});
