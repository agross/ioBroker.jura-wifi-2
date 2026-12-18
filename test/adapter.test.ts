import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { startAdapter, until } from './fixtures/adapter';
import { SimulatedMachine, token } from './fixtures/machine';
import { catalogFor } from '../src/lib/jura';

const config = { host: 'localhost', pollInterval: 1, setupPin: '', token };
const espresso = 'products.catalog.Espresso';
const commandResult = 'info.commandResult';
const espressoCommand = '@TP:02000809000002000100000000000000';

async function startPaired(
  t: TestContext,
  customRecipes?: ioBroker.AdapterConfig['customRecipes'],
) {
  const machine = new SimulatedMachine();
  const fixture = await startAdapter(t, machine, { ...config, customRecipes });
  await fixture.poll();
  await fixture.poll();
  await until(
    () =>
      fixture.adapter.states.get(commandResult)?.val === 'Statistics refreshed',
    'the startup statistics result',
  );
  return { machine, ...fixture };
}

test('command buttons are write-only on creation and upgrade', async t => {
  const { adapter } = await startAdapter(t, new SimulatedMachine(), config, store => {
    store.objects.set('commands.stop', {
      type: 'state',
      common: { name: 'Stop', type: 'boolean', role: 'button.stop', read: true, write: true, dontDelete: true },
      native: {},
    });
  });
  for (const id of ['commands.stop', 'commands.refreshStatistics']) {
    const button = adapter.objects.get(id)!;
    assert.equal(button.common.read, false);
    assert.equal(button.common.write, true);
    assert.equal(adapter.states.get(id)?.val, false);
  }
  assert.equal(adapter.objects.get('commands.stop')?.common.dontDelete, true);
  assert.equal(adapter.objects.get('commands.brew')?.common.read, true);
});

test('catalog migration preserves brew switches and history while removing state parents', async t => {
  for (const upgrade of [false, true]) {
    await t.test(upgrade ? 'existing catalog state' : 'fresh installation', async t => {
      const history = { 'history.0': { enabled: true } };
      const { adapter, poll } = await startAdapter(t, new SimulatedMachine(), config, store => {
        if (!upgrade) return;
        store.objects.set('products.catalog', {
          type: 'state',
          common: { name: 'Catalog', type: 'string', role: 'json', read: true, write: false, custom: history },
          native: {},
        });
        store.write('products.catalog', '[]', true);
        store.objects.set(espresso, {
          type: 'state',
          common: { name: 'Brew Espresso', type: 'boolean', role: 'switch', read: true, write: true, custom: history, dontDelete: true },
          native: {},
        });
      });
      if (upgrade) assert.equal(adapter.states.get('products.catalogData')?.val, '[]');
      await poll();
      assert.equal(adapter.objects.get('products.catalog')?.type, 'channel');
      assert.equal(adapter.states.has('products.catalog'), false);
      assert(Array.isArray(JSON.parse(String(adapter.states.get('products.catalogData')?.val))));
      assert.equal(adapter.objects.get(espresso)?.type, 'state');
      for (const [id, object] of adapter.objects) {
        if (object.type === 'state') {
          assert(![...adapter.objects.keys()].some(child => child.startsWith(id + '.')), `${id} must not have children`);
        }
      }
      if (upgrade) {
        assert.deepEqual((adapter.objects.get('products.catalogData')?.common as ioBroker.StateCommon).custom, history);
        assert.deepEqual((adapter.objects.get(espresso)?.common as ioBroker.StateCommon).custom, history);
        assert.equal(adapter.objects.get(espresso)?.common.dontDelete, true);
      }
    });
  }
});

test('upgrade replaces invalid ID characters and retains product labels', async t => {
  const name = 'Hotwater Portion(Green tea)';
  const { adapter, poll } = await startAdapter(t, new SimulatedMachine(), {
    ...config,
    customRecipes: [{ name: 'Tea,- (🌿)', recipe: '{"productCode":2}' }],
  }, store => {
    for (const group of ['catalog', 'counts']) {
      const brew = group === 'catalog';
      store.objects.set(`products.${group}.${name}`, {
        type: 'state',
        from: 'system.adapter.jura-wifi-2.0',
        common: { name: brew ? `Brew ${name}` : name, type: brew ? 'boolean' : 'number',
          role: brew ? 'switch' : 'value', read: true, write: brew },
        native: {},
      });
    }
  });
  await poll();
  await poll();
  await until(() => adapter.states.get(commandResult)?.val === 'Statistics refreshed', 'startup statistics');
  for (const id of adapter.objects.keys()) assert.match(id, /^[a-zA-Z0-9_.,-]+$/);
  assert.equal(adapter.objects.get('products.catalog.Hotwater_Portion_Green_tea_')?.common.name, `Brew ${name}`);
  assert.equal(adapter.objects.get('products.counts.Hotwater_Portion_Green_tea_')?.common.name, name);
  assert.equal(adapter.objects.get('products.custom.Tea,-____')?.common.name, 'Brew Tea,- (🌿)');
});

test('cold brew catalog switches use the base product code and follow machine support', async t => {
  const cold = 'products.catalog.Cold_Brew_Espresso';
  const { adapter, machine, poll } = await startPaired(t);
  assert.equal(adapter.objects.get(espresso)?.common.name, 'Brew Espresso');
  assert.equal(adapter.objects.get(cold)?.common.name, 'Brew Cold Brew Espresso');
  assert.equal(adapter.objects.has('products.catalog.Cold_Brew_Barista_Lungo'), false);
  assert.equal(adapter.objects.has('products.counts.Cold_Brew_Espresso'), false);

  adapter.write(cold, true);
  await until(
    () => adapter.states.get(cold)?.ack === true,
    'cold brew acknowledgment',
  );
  assert.equal(adapter.states.get(cold)?.val, false);
  assert.deepEqual(machine.brewRequests, ['@TP:02000809000080000100000000000000']);
  assert.equal(
    adapter.states.get(commandResult)?.val,
    'Machine accepted brew request for Cold Brew Espresso',
  );

  machine.model = 'EF1091 V01.00';
  await poll();
  assert.equal(adapter.objects.has(cold), false);
  assert.equal(adapter.objects.has(espresso), true);
});

test('a custom drink sends its saved recipe and resets after acceptance', async t => {
  const id = 'products.custom.My_Drink';
  const { adapter, machine, poll } = await startPaired(t, [
    {
      name: 'My Drink',
      recipe: '{"productCode":5,"water":90,"milkAmount":9,"milkFoam":2}',
    },
  ]);
  assert.equal(adapter.objects.get(id)?.common.name, 'Brew My Drink');
  assert.equal(adapter.states.get(id)?.val, false);

  adapter.write(id, true, true);
  adapter.write(id, false);
  await poll();
  assert.deepEqual(machine.brewRequests, []);

  const response = machine.holdNextBrewReply();
  const pending = adapter.write(id, true);
  await response.arrived;
  assert.deepEqual(machine.brewRequests, [
    '@TP:05000512090201000100000000000000',
  ]);
  assert.deepEqual(adapter.states.get(id), pending);
  await response.release('@tp');
  await until(
    () => adapter.states.get(id)?.ack === true,
    'custom drink acknowledgment',
  );
  assert.equal(adapter.states.get(id)?.val, false);
  assert.equal(
    adapter.states.get(commandResult)?.val,
    'Machine accepted brew request for My Drink',
  );
});

test('a guided custom drink uses selected overrides and ignores values from a previous base drink', async t => {
  const id = 'products.custom.Guided_Milkcoffee';
  const { adapter, machine } = await startPaired(t, [
    {
      name: 'Guided Milkcoffee',
      useJson: false,
      recipe: '{"productCode":2}',
      productCode: '5',
      strength: '2:1',
      water: 'default',
      milkAmount: '5:9',
      milkFoam: '5:0',
      grindLevel: '5:1',
      milkFoamTemperature: '5:8',
      grinderRatio: '2:4',
      preselections: '5:coldbrew',
    },
  ]);
  adapter.write(id, true);
  await until(
    () => adapter.states.get(id)?.ack === true,
    'guided drink acknowledgment',
  );
  assert.equal(adapter.states.get(id)?.val, false);
  assert.deepEqual(machine.brewRequests, [
    '@TP:05100512090080000100000000800000',
  ]);
});

function recipeOptionsFrom(
  adapter: Awaited<ReturnType<typeof startAdapter>>['adapter'],
) {
  return (message: {
    productCode?: string;
    parameter?: string;
    selected?: string;
  } = {}) => {
    adapter.emit('message', {
      command: 'customRecipeOptions',
      from: 'system.adapter.admin.0',
      message,
      callback: { id: 1, ack: false, time: 0, message },
    });
    return adapter.replies.at(-1)?.data;
  };
}

test('Admin recipe options follow the detected catalog and the selected product', async t => {
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, config);
  const options = recipeOptionsFrom(adapter);

  assert.deepEqual(options(), []);
  await poll();
  const products = options();
  assert(Array.isArray(products));
  assert.deepEqual(
    products.slice(0, 5).map(option => option.label),
    ['Barista Lungo', 'Cafe Barista', 'Cappuccino', 'Coffee', 'Cortado'],
  );
  assert.deepEqual(
    products.find(option => option.value === '5'),
    { value: '5', label: 'Milkcoffee' },
  );
  assert.deepEqual(options({ productCode: '2', parameter: 'milkFoam' }), []);
  const foam = options({ productCode: '5', parameter: 'milkFoam' });
  assert(Array.isArray(foam));
  assert.deepEqual(foam.slice(0, 2), [
    { value: 'default', label: 'Use default (3 s)' },
    { value: '5:0', label: '0 s' },
  ]);
  assert.deepEqual(foam.at(-1), { value: '5:45', label: '45 s' });
  const bypass = options({ productCode: '40', parameter: 'bypass' });
  assert(Array.isArray(bypass));
  assert.deepEqual(bypass.slice(0, 3), [
    { value: 'default', label: 'Use default (50 ml)' },
    { value: '40:0', label: '0 ml' },
    { value: '40:5', label: '5 ml' },
  ]);
  const water = options({
    productCode: '48',
    parameter: 'water',
    selected: '43:45',
  });
  assert(Array.isArray(water));
  assert.deepEqual(water[0], { value: '43:45', label: 'Use default (90 ml)' });
  assert.deepEqual(options({ productCode: '12', parameter: 'strokes' }), [
    { value: 'default', label: 'Use machine default' },
    ...[1, 2, 3, 4, 5].map(n => ({ value: `12:${n}`, label: String(n) })),
  ]);
  assert.deepEqual(options({ productCode: '4', parameter: 'preselections', selected: '2:double' }), [
    { value: '2:double', label: 'None' },
    { value: '4:powder', label: 'Ground coffee' },
    { value: '4:xtrashot', label: 'Extra shot' },
    { value: '4:coldbrew', label: 'Cold brew' },
  ]);
  assert.deepEqual(options({ productCode: '4', parameter: 'grinderRatio' }), []);
  assert.deepEqual(options({ productCode: '2', parameter: 'grindLevel' }), [
    { value: 'default', label: 'Use machine default' },
    { value: '2:1', label: 'Very coarse' },
    { value: '2:2', label: 'Coarse' },
    { value: '2:3', label: 'Medium' },
    { value: '2:4', label: 'Fine' },
    { value: '2:5', label: 'Very fine' },
  ]);

  machine.model = 'EF1060 V01.00';
  await poll();
  assert.deepEqual(options({ productCode: '2', parameter: 'grinderRatio' }), [
    { value: 'default', label: 'Use machine default' },
    { value: '2:0', label: '100 / 0' },
    { value: '2:2', label: '50 / 50' },
    { value: '2:4', label: '0 / 100' },
  ]);

  machine.model = 'EF1123 V01.00';
  await poll();
  assert.deepEqual(options({ productCode: '2', parameter: 'grindLevel' }), [
    { value: 'default', label: 'Use machine default' },
    { value: '2:1', label: 'Very coarse' },
    { value: '2:2', label: 'Coarse' },
  ]);
  const preselections = options({ productCode: '2', parameter: 'preselections' });
  assert(Array.isArray(preselections));
  assert.deepEqual(
    preselections.filter(option => option.value.includes('+')),
    [
      { value: '2:coldbrew+strongcoldbrew', label: 'Cold brew + Strong cold brew' },
      { value: '2:lightbrew+double', label: 'Light brew + Double' },
    ],
  );
  assert.deepEqual(machine.brewRequests, []);
});

test('Admin can edit saved tea water after a restart with the machine off', async t => {
  const machine = new SimulatedMachine();
  machine.online = false;
  const { adapter, poll } = await startAdapter(t, machine, config, store => {
    store.write('info.model', 'EF545M V02.01', true);
  });
  await poll();
  assert.equal(adapter.states.get('info.reachable')?.val, false);

  const options = recipeOptionsFrom(adapter);
  const products = options();
  assert(Array.isArray(products));
  assert.deepEqual(products.find(option => option.value === '13'), {
    value: '13',
    label: 'Hotwater Portion',
  });
  const water = options({
    productCode: '13',
    parameter: 'water',
    selected: '13:200',
  });
  assert(Array.isArray(water));
  assert.deepEqual(water.find(option => option.value === '13:200'), {
    value: '13:200',
    label: '200 ml',
  });
  assert.deepEqual(water.find(option => option.value === '13:205'), {
    value: '13:205',
    label: '205 ml',
  });
});

test('invalid custom drink parameters leave the switch unacknowledged', async t => {
  const id = 'products.custom.Too_Much_Milk';
  const { adapter, machine } = await startPaired(t, [
    { name: 'Too Much Milk', recipe: '{"productCode":5,"milkAmount":100}' },
  ]);
  const pending = adapter.write(id, true);
  await until(
    () =>
      adapter.states.get(commandResult)?.val ===
      'brew: Invalid milkAmount for Milkcoffee',
    'recipe validation failure',
  );
  assert.deepEqual(adapter.states.get(id), pending);
  assert.deepEqual(machine.brewRequests, []);
});

test('custom drink synchronization removes stale switches and skips ambiguous names', async t => {
  const prefix = 'products.custom.';
  const { adapter } = await startAdapter(
    t,
    new SimulatedMachine(),
    {
      ...config,
      customRecipes: [
        { name: 'Same.Name', recipe: '{"productCode":2}' },
        { name: 'Same_Name', recipe: '{"productCode":3}' },
        { name: 'Espresso', recipe: '{"productCode":2}' },
        { name: 'espresso', recipe: '{"productCode":3}' },
        { name: 'Invalid JSON', recipe: '[' },
      ],
    },
    store => {
      store.objects.set(prefix + 'Old Drink', {
        type: 'state',
        common: {
          name: 'Brew Old Drink',
          role: 'switch',
        } as ioBroker.StateCommon,
        native: { customRecipe: true },
      });
    },
  );
  for (const name of ['Old Drink', 'Same_Name', 'Invalid JSON', 'Espresso', 'espresso']) {
    assert.equal(adapter.objects.has(prefix + name), false);
  }
  assert(adapter.warnings.includes('Custom drink names must have distinct state IDs: espresso'));
});

test('preserved obsolete switches become inactive and a returning recipe works again', async t => {
  const history = { 'history.0': { enabled: true } };
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, {
    ...config,
    customRecipes: [{ name: 'Returning Drink', recipe: '{"productCode":2}' }],
  }, store => {
    for (const [id, name, native] of [
      ['products.custom.Removed', 'Brew Removed', { customRecipe: true }],
      ['products.catalog.Cold Brew Removed', 'Brew Cold Brew Removed', { coldBrew: true }],
      ['products.catalog.02', 'Brew Espresso', {}],
      ['products.custom.Returning_Drink', 'Brew Returning Drink (inactive)', { customRecipe: true }],
    ] as const) {
      store.objects.set(id, {
        type: 'state',
        from: 'system.adapter.jura-wifi-2.0',
        common: { name, type: 'boolean', role: name.endsWith(' (inactive)') ? 'state' : 'switch', read: true, write: !name.endsWith(' (inactive)'), custom: history, dontDelete: true },
        native,
      });
    }
  });
  await poll();
  await poll();
  await until(() => adapter.states.get(commandResult)?.val === 'Statistics refreshed', 'startup statistics');
  for (const id of ['products.custom.Removed', 'products.catalog.Cold Brew Removed', 'products.catalog.02']) {
    const object = adapter.objects.get(id)!;
    assert.equal((object.common as ioBroker.StateCommon).write, false);
    assert.equal((object.common as ioBroker.StateCommon).role, 'state');
    assert(typeof object.common.name === 'string' && object.common.name.endsWith(' (inactive)'));
    assert.deepEqual((object.common as ioBroker.StateCommon).custom, history);
    assert.equal(object.common.dontDelete, true);
    adapter.write(id, true);
  }
  assert.deepEqual(machine.brewRequests, []);
  const restored = adapter.objects.get('products.custom.Returning_Drink')!;
  assert.equal((restored.common as ioBroker.StateCommon).write, true);
  assert.equal(restored.common.name, 'Brew Returning Drink');
  assert.deepEqual((restored.common as ioBroker.StateCommon).custom, history);
  adapter.write('products.custom.Returning_Drink', true);
  await until(() => machine.brewRequests.length === 1, 'restored recipe command');
});

test('case-only custom recipe renames reuse protected IDs and keep brewing', async t => {
  const history = { 'history.0': { enabled: true } };
  const existingId = 'products.custom.My_Drink';
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, {
    ...config,
    customRecipes: [{ name: 'my drink', recipe: '{"productCode":2}' }],
  }, store => {
    store.objects.set(existingId, {
      type: 'state',
      common: { name: 'Brew My Drink', type: 'boolean', role: 'switch', read: true, write: true, custom: history, dontDelete: true },
      native: { customRecipe: true },
    });
  });
  await poll();
  await poll();
  await until(() => adapter.states.get(commandResult)?.val === 'Statistics refreshed', 'startup statistics');
  assert.equal(adapter.objects.has('products.custom.my_drink'), false);
  const object = adapter.objects.get(existingId)!;
  assert.equal(object.common.name, 'Brew my drink');
  assert.deepEqual((object.common as ioBroker.StateCommon).custom, history);
  assert.equal(object.common.dontDelete, true);
  const ids = [...adapter.objects.keys()].map(id => id.toLowerCase());
  assert.equal(new Set(ids).size, ids.length);
  adapter.write(existingId, true);
  await until(() => machine.brewRequests.length === 1, 'case-renamed recipe command');
});

test('a case-insensitive conflict with a user-managed state rejects the custom recipe', async t => {
  const { adapter } = await startAdapter(t, new SimulatedMachine(), {
    ...config,
    customRecipes: [{ name: 'my drink', recipe: '{"productCode":2}' }],
  }, store => {
    store.objects.set('products.custom.My_Drink', {
      type: 'state',
      common: { name: 'User-managed state', type: 'boolean', role: 'state', read: true, write: false, dontDelete: true },
      native: {},
    });
  });
  assert.equal(adapter.objects.has('products.custom.my_drink'), false);
  assert.equal(adapter.objects.get('products.custom.My_Drink')?.common.name, 'User-managed state');
  assert(adapter.warnings.includes('Custom drink conflicts with existing state IDs: my drink'));
});

test('catalog names differing only by case get product-code suffixes', async t => {
  const catalog = catalogFor('EF545M V02.01')!;
  const coffee = catalog.products.find(product => product.name === 'Coffee')!;
  const originalName = coffee.name;
  coffee.name = 'espresso';
  t.after(() => {
    coffee.name = originalName;
  });
  const { adapter } = await startPaired(t);
  assert(adapter.objects.has('products.catalog.Espresso__02_'));
  assert(adapter.objects.has('products.catalog.espresso__03_'));
  const ids = [...adapter.objects.keys()].map(id => id.toLowerCase());
  assert.equal(new Set(ids).size, ids.length);
});

test('a brew switch resets only after the machine accepts the request', async t => {
  const { adapter, machine, poll } = await startPaired(t);
  assert.deepEqual(adapter.objects.get(espresso)?.common, {
    name: 'Brew Espresso',
    type: 'boolean',
    role: 'switch',
    read: true,
    write: true,
    def: false,
  });
  assert.equal(adapter.states.get(espresso)?.val, false);

  for (const [value, ack] of [
    [false, false],
    [true, true],
  ]) {
    const pollsBefore = machine.polls;
    adapter.write(espresso, value, ack);
    await poll();
    assert.equal(
      machine.polls,
      pollsBefore + 1,
      'only the normal poll should run',
    );
    assert.deepEqual(machine.brewRequests, []);
  }

  machine.ready = false;
  const pending = adapter.write(espresso, true);
  await until(
    () =>
      adapter.states.get(commandResult)?.val ===
      'brew: Machine is not ready to brew',
    'the rejected brew',
  );
  assert.deepEqual(adapter.states.get(espresso), pending);
  assert.deepEqual(machine.brewRequests, []);

  machine.ready = true;
  const beforeSuccess = adapter.writes.length;
  const response = machine.holdNextBrewReply();
  const requested = adapter.write(espresso, true);
  await response.arrived;
  await response.release('@TB');
  await poll();
  assert.deepEqual(adapter.states.get(espresso), requested);
  await response.release('@tp');
  await until(
    () => adapter.states.get(espresso)?.ack === true,
    'the acknowledged reset',
  );
  await until(() => machine.brewRequests.length > 0, 'the espresso request');
  assert.deepEqual(machine.brewRequests, [espressoCommand]);
  assert.deepEqual(
    adapter.writes
      .slice(beforeSuccess)
      .filter(({ id }) => id === espresso || id === commandResult),
    [
      { id: espresso, val: true, ack: false },
      {
        id: commandResult,
        val: 'Machine accepted brew request for Espresso',
        ack: true,
      },
      { id: espresso, val: false, ack: true },
    ],
  );
});

test('a machine brew rejection leaves the switch unacknowledged', async t => {
  const { adapter, machine } = await startPaired(t);
  machine.brewReply = '@tp:00';
  const requested = adapter.write(espresso, true);
  await until(
    () =>
      adapter.states.get(commandResult)?.val ===
      'brew: Machine rejected the brew request',
    'the machine rejection',
  );
  assert.deepEqual(adapter.states.get(espresso), requested);
  assert.deepEqual(machine.brewRequests, [espressoCommand]);
});

test('a missing machine brew reply leaves the switch unacknowledged', async t => {
  const { adapter, machine } = await startPaired(t);
  machine.brewReply = null;
  const requested = adapter.write(espresso, true);
  await until(
    () =>
      adapter.states.get(commandResult)?.val ===
      'brew: No matching TCP reply from machine',
    'the missing reply error',
  );
  assert.deepEqual(adapter.states.get(espresso), requested);
  assert.deepEqual(machine.brewRequests, [espressoCommand]);
});

test(
  'an in-flight brew leaves a newer write pending',
  { timeout: 8000 },
  async t => {
    const { adapter, machine, poll } = await startPaired(t);
    const auth = machine.holdNextAuthentication();
    adapter.write(espresso, true);
    await auth.arrived;

    const newer = adapter.write(espresso, true);
    await auth.release();
    await until(
      () =>
        adapter.states.get(commandResult)?.val ===
        'Machine accepted brew request for Espresso',
      'the first brew result',
    );
    // A subsequent poll gives the completed operation time to acknowledge its write.
    await poll();
    assert.deepEqual(machine.brewRequests, [espressoCommand]);
    assert.deepEqual(adapter.states.get(espresso), newer);
  },
);

test('an unpaired machine is reachable without an authenticated connection', async t => {
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, {
    ...config,
    token: '',
  });
  await poll();
  assert.equal(adapter.states.get('info.reachable')?.val, true);
  assert.equal(adapter.states.get('info.connection')?.val, false);
  assert.deepEqual(machine.requests, []);
});

test('milk cleaning activity has a separate indicator and preserves the reported phase', async t => {
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, {
    ...config,
    token: '',
  });
  await poll();
  assert.equal(adapter.states.get('status.milkCleaning')?.val, false);

  machine.brewing = true;
  machine.phaseCode = 0xff;
  await poll();
  assert.equal(adapter.states.get('status.phase')?.val, 'P_Mode');
  assert.equal(adapter.states.get('status.phaseCode')?.val, 255);
  assert.equal(adapter.states.get('status.milkCleaning')?.val, true);
  assert.equal(adapter.states.get('status.milkCleaningNecessary')?.val, false);

  machine.phaseCode = 0x34;
  await poll();
  assert.equal(adapter.states.get('status.milkCleaning')?.val, false);
});

test('the milk cleaning indicator follows the active cleaning alert', async t => {
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, {
    ...config,
    token: '',
  });
  const indicator = 'status.milkCleaningNecessary';
  machine.idleAlertBits = [41];
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, true);
  assert.equal(adapter.states.get(indicator)?.ack, true);

  machine.brewing = true;
  await poll();
  assert.equal(adapter.states.get('status.activeAlerts')?.val, null);
  assert.equal(adapter.states.get(indicator)?.val, false);

  machine.brewing = false;
  machine.idleAlertBits = [42];
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, false);
});

test('the filterChangeNecessary indicator follows idle alert bit 32', async t => {
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, {
    ...config,
    token: '',
  });
  const indicator = 'status.filterChangeNecessary';

  machine.idleAlertBits = [32];
  await poll();
  assert.equal(adapter.objects.get(indicator)?.common.type, 'boolean');
  assert.equal(adapter.objects.get(indicator)?.common.write, false);
  assert.equal(adapter.states.get(indicator)?.val, true);
  assert.equal(adapter.states.get(indicator)?.ack, true);

  machine.idleAlertBits = [31, 33];
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, false);

  machine.idleAlertBits = [32];
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, true);

  machine.brewing = true;
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, false);
});

test('the noBeans indicator follows idle alert bit 10', async t => {
  const machine = new SimulatedMachine();
  const { adapter, poll } = await startAdapter(t, machine, {
    ...config,
    token: '',
  });
  const indicator = 'status.noBeans';

  machine.idleAlertBits = [10, 13];
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, true);
  assert.equal(adapter.states.get(indicator)?.ack, true);

  machine.idleAlertBits = [13];
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, false);

  machine.idleAlertBits = [10];
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, true);

  machine.brewing = true;
  await poll();
  assert.equal(adapter.states.get(indicator)?.val, false);
});

test('a paired machine reconnects after an outage without pairing again', async t => {
  const machine = new SimulatedMachine();
  const { adapter, now, poll } = await startAdapter(t, machine, config);
  await poll();
  assert.equal(adapter.states.get('info.connection')?.val, true);
  assert.equal(adapter.states.get('info.reachable')?.val, true);

  machine.online = false;
  await poll();
  assert.equal(adapter.states.get('info.connection')?.val, false);
  assert.equal(adapter.states.get('info.reachable')?.val, false);

  machine.online = true;
  machine.acceptsToken = false;
  await poll();
  assert.equal(adapter.states.get('info.connection')?.val, false);
  assert.equal(adapter.states.get('info.reachable')?.val, true);

  machine.acceptsToken = true;
  await poll(now() + 10_000);
  assert.equal(adapter.states.get('info.connection')?.val, true);
  assert.equal(adapter.states.get('info.reachable')?.val, true);
  assert.deepEqual(machine.requests, [
    `@HP:,696F42726F6B6572,${token}`,
    `@HP:,696F42726F6B6572,${token}`,
    `@HP:,696F42726F6B6572,${token}`,
  ]);
});

test('statistics refresh at startup and wait for idle when ten minutes are due', async t => {
  const { adapter, machine, now, poll } = await startPaired(t);
  assert.equal(machine.statisticsReads, 1);
  assert.equal(adapter.states.get('products.counts.Total')?.val, 12);
  assert.equal(adapter.states.get('products.counts.2_Espressi')?.val, 2);
  assert.equal(adapter.states.get('products.counts.2_Coffee')?.val, 3);
  assert.equal(adapter.objects.has('products.catalog.2_Espressi'), false);
  assert.equal(adapter.objects.has('products.catalog.2_Coffee'), false);
  const due = now() + 600_000;

  await poll(due - 1000);
  assert.equal(machine.statisticsReads, 1);

  await poll(due);
  await until(
    () => machine.statisticsReads === 2,
    'the ten-minute statistics refresh',
  );

  machine.brewing = true;
  await poll(due + 600_000);
  assert.equal(adapter.states.get('status.productRunning')?.val, true);
  assert.equal(machine.statisticsReads, 2);

  machine.brewing = false;
  await poll();
  await until(
    () => machine.statisticsReads === 3,
    'the deferred statistics refresh',
  );
  await poll();
  assert.equal(machine.statisticsReads, 3);
});

test('only a valid Admin pairing request reaches the machine', async t => {
  const machine = new SimulatedMachine();
  const { adapter } = await startAdapter(t, machine, {});
  const admin = 'system.adapter.admin.0';
  function request(
    id: number,
    from: string,
    message: { host?: string; setupPin?: string },
  ) {
    adapter.emit('message', {
      command: 'pair',
      from,
      message,
      callback: { id, ack: false, time: 0, message },
    });
  }

  request(1, admin, { setupPin: '' });
  request(2, 'system.adapter.javascript.0', {
    host: 'localhost',
    setupPin: '',
  });
  assert.deepEqual(
    adapter.replies.map(reply => [reply.callback.id, reply.to, reply.data]),
    [[1, admin, { error: 'Enter the machine IPv4 address or hostname.' }]],
  );
  assert.equal(machine.polls, 0);
  assert.deepEqual(machine.requests, []);

  request(3, admin, { host: 'localhost', setupPin: '' });
  await until(() => adapter.replies.length === 2, 'the pairing token');
  assert.deepEqual(
    adapter.replies.map(reply => reply.callback.id),
    [1, 3],
  );
  assert.deepEqual(adapter.replies[1].data, {
    result: 'paired',
    native: { host: 'localhost', setupPin: '', token },
  });
  assert.equal(machine.polls, 1);
  assert.deepEqual(machine.requests, ['@HP:,696F42726F6B6572,']);
});

test('statistics rename generated state IDs and preserve legacy history settings', async t => {
  const machine = new SimulatedMachine();
  const hexEspresso = 'products.counts.02';
  const hexCoffee = 'products.counts.03';
  const oldCappuClean = 'maintenance.cycles.cappu_clean';
  const oldFilterChange = 'maintenance.percent.filter_change';
  const history = { 'history.0': { enabled: true } };
  const { adapter, poll } = await startAdapter(t, machine, config, store => {
    for (const [id, name, custom] of [
      [hexEspresso, 'Espresso', undefined],
      [hexCoffee, 'Coffee', history],
      [oldCappuClean, 'Cappu clean', undefined],
      [oldFilterChange, 'Filter change', history],
    ] as const) {
      store.objects.set(id, {
        from: 'system.adapter.jura-wifi-2.0',
        type: 'state',
        common: {
          name,
          type: 'number',
          role: 'value',
          read: true,
          write: false,
          ...(custom && { custom }),
        },
        native: {},
      });
      store.write(id, 3, true);
    }
  });

  await poll();
  await poll();
  await until(
    () => adapter.states.get(commandResult)?.val === 'Statistics refreshed',
    'the named counters',
  );
  assert.equal(adapter.states.get('products.counts.Espresso')?.val, 5);
  assert.equal(adapter.states.get('products.counts.Total')?.val, 12);
  assert.equal(adapter.states.get('products.counts.Coffee')?.val, 7);
  assert.equal(adapter.states.get('maintenance.percent.descaling')?.val, null);
  assert.equal(adapter.states.get('maintenance.cycles.cappuClean')?.val, 6);
  assert.equal(adapter.states.get('maintenance.percent.filterChange')?.val, 80);
  assert.equal(adapter.objects.has(oldCappuClean), false);
  assert.equal(adapter.states.has(oldCappuClean), false);
  assert.deepEqual(
    (adapter.objects.get(oldFilterChange)?.common as ioBroker.StateCommon | undefined)?.custom,
    history,
  );
  assert.equal(adapter.states.get(oldFilterChange)?.val, 3);
  assert.equal(adapter.objects.has(hexEspresso), false);
  assert.equal(adapter.states.has(hexEspresso), false);
  const legacy = adapter.objects.get(hexCoffee);
  assert.equal(legacy?.type, 'state');
  assert.deepEqual((legacy?.common as ioBroker.StateCommon | undefined)?.custom, history);
  assert.equal(adapter.states.get(hexCoffee)?.val, 3);
});
