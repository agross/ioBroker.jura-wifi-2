import { Adapter, type AdapterOptions } from '@iobroker/adapter-core';
import {
  authenticated,
  brewFields,
  brewPayload,
  catalogFor,
  grinderOptions,
  pair,
  pollStatus,
  preselectionOptions,
  productCounters,
  readStatistics,
  type Credentials,
  type MachineCatalog,
  type MachineStatus,
  type Product,
  type Statistics,
} from './lib/jura';

declare global {
  namespace ioBroker {
    interface AdapterConfig {
      host?: string;
      pollInterval?: number;
      setupPin?: string;
      token?: string;
      customRecipes?: CustomRecipeConfig[];
    }
  }
}

type ProductIdentity = Pick<Product, 'code' | 'name'>;
type BrewRequest = Record<string, unknown>;
type CustomRecipeConfig = {
  name: string;
  recipe?: string;
  useJson?: boolean;
  productCode?: string;
} & Partial<Record<RecipeParameter, string>>;
type CustomRecipe = { name: string; request: BrewRequest };
type ProductSwitch = { product: Product; name: string; coldBrew?: true };
type BrewSwitch = ProductSwitch | CustomRecipe;
type PairingResponse =
  | { error: string }
  | {
      result: 'paired';
      native: { host: string; setupPin: string; token: string };
    };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseBrewRequest(json: string): BrewRequest {
  const request: unknown = JSON.parse(json);
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Brew request must be a JSON object');
  }
  return request as BrewRequest;
}

const recipeParameters = {
  grindLevel: { field: 'grindLevel', unit: '' },
  strength: { field: 'strength', unit: '' },
  water: { field: 'water', unit: ' ml' },
  milkAmount: { field: 'milkAmount', unit: ' s' },
  milkFoam: { field: 'milk', unit: ' s' },
  bypass: { field: 'bypass', unit: ' ml' },
  strokes: { field: 'strokes', unit: '' },
  milkPause: { field: 'milkPause', unit: ' s' },
  milkTemperature: { field: 'milkTemperature', unit: '' },
  milkFoamTemperature: { field: 'milkFoamTemperature', unit: '' },
  temperature: { field: 'defaultTemperature', unit: '' },
} as const satisfies Record<string, { field: keyof Product; unit: string }>;
type RangeParameter = keyof typeof recipeParameters;
type RecipeParameter = RangeParameter | 'grinderRatio' | 'preselections';

const grindLevelLabels = new Map([
  ['1', 'Very coarse'],
  ['2', 'Coarse'],
  ['3', 'Medium'],
  ['4', 'Fine'],
  ['5', 'Very fine'],
]);

function customBrewRequest(row: CustomRecipeConfig): BrewRequest {
  if (row.useJson ?? Boolean(row.recipe)) {
    return parseBrewRequest(row.recipe ?? '');
  }

  const productCode = Number(row.productCode);
  if (!Number.isInteger(productCode) || productCode <= 0) {
    throw new Error('Select a base drink or enter a JSON recipe');
  }
  const request: BrewRequest = { productCode };
  const prefix = `${productCode}:`;
  const keys = [
    ...Object.keys(recipeParameters),
    'grinderRatio',
    'preselections',
  ] as RecipeParameter[];
  for (const key of keys) {
    const option = row[key];
    // An override selected for an earlier base drink must not affect the new one.
    if (typeof option === 'string' && option.startsWith(prefix)) {
      const value = option.slice(prefix.length);
      request[key] =
        key === 'preselections'
          ? value.split('+')
          : key === 'temperature'
            ? value
            : Number(value);
    }
  }
  return request;
}

function recipeOptions(
  machine: MachineCatalog | null | undefined,
  {
    productCode,
    parameter,
    selected,
  }: {
    productCode?: unknown;
    parameter?: unknown;
    selected?: unknown;
  },
) {
  if (!machine) return [];
  if (parameter === undefined) {
    return machine.products
      .map(({ code, name }) => ({ value: String(code), label: name }))
      .sort((a, b) => a.label.localeCompare(b.label, 'en'));
  }
  const product = machine.products.find(
    ({ code }) => String(code) === productCode,
  );
  if (!product || typeof parameter !== 'string') return [];
  // Admin renders the raw selection when its value is missing from the menu.
  // A selection for another product already means "use default" when brewing.
  const defaultOption =
    typeof selected === 'string' &&
    /^\d+:/.test(selected) &&
    !selected.startsWith(`${product.code}:`)
      ? selected
      : 'default';
  const profileOptions =
    parameter === 'preselections'
      ? preselectionOptions(product, machine)
      : parameter === 'grinderRatio' || parameter === 'grindLevel'
        ? grinderOptions(product, parameter)
        : [];
  if (profileOptions.length) {
    return [
      {
        value: defaultOption,
        label: parameter === 'preselections' ? 'None' : 'Use machine default',
      },
      ...profileOptions.map(({ value, label }) => ({
        value: `${product.code}:${value}`,
        label:
          parameter === 'grindLevel'
            ? grindLevelLabels.get(String(value)) ?? label
            : label,
      })),
    ];
  }
  if (!Object.hasOwn(recipeParameters, parameter)) return [];
  const { field, unit } = recipeParameters[parameter as RangeParameter];
  const setting = product[field];
  if (setting === undefined) return [];
  const values =
    typeof setting === 'string'
      ? ['LOW', 'NORMAL', 'HIGH']
      : Array.from(
          {
            length: Math.floor((setting.max - setting.min) / setting.step) + 1,
          },
          (_, i) => setting.min + i * setting.step,
        );
  const defaultValue = typeof setting === 'string' ? setting : setting.default;
  return [
    {
      value: defaultOption,
      label:
        field !== 'defaultTemperature' && 'overrideOnly' in brewFields[field]
          ? 'Use machine default'
          : `Use default (${defaultValue}${unit})`,
    },
    ...values.map(value => ({
      value: `${product.code}:${value}`,
      label:
        field === 'grindLevel'
          ? grindLevelLabels.get(String(value)) ?? String(value)
          : `${value}${unit}`,
    })),
  ];
}

const commands = {
  brew: ['Brew with JSON parameters', 'string', 'json', ''],
  stop: ['Stop the current product step', 'boolean', 'button.stop', false],
  refreshStatistics: [
    'Read product and maintenance counters',
    'boolean',
    'button',
    false,
  ],
} as const;

type Command = keyof typeof commands;

function isCommand(command: string): command is Command {
  return Object.hasOwn(commands, command);
}

// Avoid authentication traffic during brewing and keep retries off the fast UDP poll path.
const AUTH_RECHECK_MS = 60000;
const AUTH_RETRY_MS = 10000;
const STATISTICS_INTERVAL_MS = 10 * 60 * 1000;

const statusStates = {
  'info.name': ['Machine name', 'string', 'info.name'],
  'info.model': ['Model and firmware', 'string', 'text'],
  'info.module': ['WiFi module and firmware', 'string', 'text'],
  'info.articleNumber': ['Article number', 'number', 'value'],
  'info.commandResult': ['Last command result', 'string', 'text'],
  'status.productRunning': ['Product running', 'boolean', 'indicator.working'],
  'status.ready': ['Coffee ready', 'boolean', 'indicator'],
  'status.activeAlerts': ['Active idle flags', 'string', 'json'],
  'status.filterChangeNecessary': ['Filter change necessary', 'boolean', 'indicator'],
  'status.noBeans': ['No beans', 'boolean', 'indicator'],
  'status.milkCleaning': ['Milk cleaning', 'boolean', 'indicator'],
  'status.milkCleaningNecessary': [
    'Milk cleaning necessary',
    'boolean',
    'indicator',
  ],
  'status.payload': ['Raw UDP status payload', 'string', 'text'],
  'status.phaseCode': ['Product phase code', 'number', 'value'],
  'status.phase': ['Product phase', 'string', 'text'],
  'status.dispensed': ['Water dispensed', 'number', 'value', 'ml'],
  'status.target': ['Target water', 'number', 'value', 'ml'],
  'status.progress': ['Dispensing progress', 'number', 'value', '%'],
  'products.catalogData': ['Supported products and parameters', 'string', 'json'],
} as const;

const productId = (code: number) =>
  code.toString(16).toUpperCase().padStart(2, '0');

type JuraAdapterOptions = Omit<AdapterOptions, 'name'>;

class JuraAdapter extends Adapter {
  private readonly lifecycle = new AbortController();
  private machineHost = '';
  private interval = 2000;
  private timer?: ioBroker.Timeout;
  private startup?: Promise<void>;
  private polling?: Promise<void>;
  private operation?: Promise<unknown>;
  private pairing?: Promise<string>;
  private credentials: Credentials | null = null;
  private authenticationCheck?: Promise<void>;
  private nextAuthentication?: number;
  private nextStatisticsRefresh = 0;
  private reachable?: boolean;
  private isAuthenticated = false;
  private brewRequestedUntil?: number;
  private switchCatalog?: MachineCatalog | null;
  private lastKnownCatalog: MachineCatalog | null = null;
  private countCatalog?: MachineCatalog;
  private productSwitches?: Map<string, ProductSwitch>;
  private readonly customRecipes = new Map<string, CustomRecipe>();

  constructor(options: JuraAdapterOptions = {}) {
    super({ ...options, name: 'jura-wifi-2' });
    this.on('ready', () => {
      this.startup = this.start().catch(error =>
        this.log.error(errorMessage(error)),
      );
    });
    this.on('message', (message: ioBroker.Message) => {
      this.onMessage(message).catch(error =>
        this.log.error(errorMessage(error)),
      );
    });
    this.on(
      'stateChange',
      (id: string, state: ioBroker.State | null | undefined) =>
        this.onCommand(id, state),
    );
    this.on('unload', (callback: ioBroker.EmptyCallback) => {
      this.lifecycle.abort();
      this.clearTimeout(this.timer);
      Promise.allSettled([
        this.startup,
        this.polling,
        this.operation,
        this.pairing,
      ])
        .then(() =>
          this.publish({ 'info.connection': false, 'info.reachable': false }),
        )
        .catch(error => this.log.debug(errorMessage(error)))
        .finally(callback);
    });
  }

  private async state(
    id: string,
    name: string,
    type: ioBroker.StateCommon['type'],
    role: string,
    extra: Pick<ioBroker.StateCommon, 'unit' | 'def'> &
      Partial<Pick<ioBroker.StateCommon, 'read' | 'write'>> = {},
    native: Record<string, unknown> = {},
  ) {
    await this.setObjectNotExistsAsync(id, {
      type: 'state',
      common: { name, type, role, read: true, write: false, ...extra },
      native,
    });
  }

  private async channel(id: string, name: string) {
    await this.setObjectNotExistsAsync(id, {
      type: 'channel',
      common: { name },
      native: {},
    });
  }

  private async disableStaleSwitch(id: string, object: ioBroker.StateObject) {
    if (object.common.write === false && object.common.role === 'state') return;
    const name = typeof object.common.name === 'string'
      ? object.common.name
      : object.common.name.en ?? id;
    await this.extendObjectAsync(id, {
      common: { name: `${name} (inactive)`, role: 'state', write: false },
    });
  }

  private async enableBrewSwitch(id: string, name: string) {
    await this.extendObjectAsync(id, {
      common: { name: `Brew ${name}`, role: 'switch', write: true },
    });
  }

  private async start() {
    await this.publish({ 'info.connection': false, 'info.reachable': false });
    const pin = this.config.setupPin?.trim() ?? '';
    const token = this.config.token?.trim();
    this.credentials = token ? { pin, token } : null;
    this.machineHost = this.config.host?.trim() ?? '';
    if (!this.machineHost) {
      this.log.warn(
        'Set the machine IP address or hostname in the instance settings',
      );
      return;
    }

    const interval = Number(this.config.pollInterval);
    this.interval =
      Number.isFinite(interval) && interval >= 1 && interval <= 60
        ? interval * 1000
        : 2000;
    for (const [id, name] of Object.entries({
      status: 'Machine status',
      products: 'Products',
      maintenance: 'Maintenance',
      commands: 'Commands',
    }))
      await this.channel(id, name);
    await this.prepareProductCatalog();
    for (const [id, [name, type, role, unit]] of Object.entries(statusStates)) {
      await this.state(id, name, type, role, unit ? { unit } : {});
    }
    const lastModel = (await this.getStateAsync('info.model'))?.val;
    if (typeof lastModel === 'string')
      this.lastKnownCatalog = catalogFor(lastModel);

    for (const [command, [name, type, role, idle]] of Object.entries(
      commands,
    )) {
      const id = `commands.${command}`;
      const read = !role.startsWith('button');
      await this.state(id, name, type, role, {
        read,
        write: true,
        def: idle,
      });
      if (!read && (await this.getObjectAsync(id))?.common.read) {
        await this.extendObjectAsync(id, { common: { read } });
      }
      await this.setStateAsync(id, idle, true);
    }
    await this.setStateAsync('info.commandResult', '', true);
    await this.syncCustomRecipes();
    if (this.lifecycle.signal.aborted) return;
    await this.subscribeStatesAsync('commands.*');
    await this.subscribeStatesAsync('products.catalog.*');
    await this.subscribeStatesAsync('products.custom.*');
    this.nextStatisticsRefresh = performance.now();
    if (!this.lifecycle.signal.aborted) this.schedulePoll(0);
  }

  private schedulePoll(delay: number) {
    this.timer = this.setTimeout(() => {
      this.timer = undefined;
      this.polling = this.poll()
        .catch(error => this.log.error(errorMessage(error)))
        .finally(() => {
          if (!this.lifecycle.signal.aborted) this.schedulePoll(this.interval);
        });
    }, delay);
  }

  private async prepareProductCatalog() {
    const previous = await this.getObjectAsync('products.catalog');
    if (previous?.type === 'state') {
      const current = await this.getObjectAsync('products.catalogData');
      const successor = current?.type === 'state' ? current : undefined;
      await this.setObjectAsync('products.catalogData', {
        ...previous,
        ...successor,
        _id: `${this.namespace}.products.catalogData`,
        type: 'state',
        common: {
          ...previous.common,
          ...successor?.common,
          name: 'Supported products and parameters',
          custom: {
            ...previous.common.custom,
            ...(successor?.type === 'state' ? successor.common.custom : {}),
          },
        },
        native: { ...previous.native, ...successor?.native },
      });
      await this.setObjectAsync('products.catalog', {
        ...previous,
        type: 'channel',
        common: { name: 'Product brew switches', dontDelete: previous.common.dontDelete },
      });
      const previousValue = await this.getStateAsync('products.catalog');
      if (previousValue && !(await this.getStateAsync('products.catalogData'))) {
        await this.setStateAsync('products.catalogData', previousValue.val, true);
      }
      await this.delStateAsync('products.catalog');
    } else {
      await this.channel('products.catalog', 'Product brew switches');
    }
  }

  private async poll() {
    let status: MachineStatus;
    try {
      status = await pollStatus(this.machineHost, {
        signal: this.lifecycle.signal,
      });
    } catch (error) {
      if (this.lifecycle.signal.aborted) return;
      if (this.reachable !== false) this.log.warn(errorMessage(error));
      this.reachable = false;
      this.isAuthenticated = false;
      this.nextAuthentication = undefined;
      await this.publish({ 'info.connection': false, 'info.reachable': false });
      return;
    }
    if (this.lifecycle.signal.aborted) return;

    const catalog = catalogFor(status.model);
    if (catalog !== this.switchCatalog) {
      const switches = new Map<string, ProductSwitch>();
      const products = this.productStates('catalog', catalog?.products ?? []);
      for (const [id, product] of products)
        switches.set(id, { product, name: product.name });
      if (catalog) {
        for (const [id, product] of products) {
          if (
            !preselectionOptions(product, catalog).some(
              ({ value }) => value === 'coldbrew',
            )
          )
            continue;
          const coldId = id.replace('products.catalog.', 'products.catalog.Cold_Brew_');
          if (!switches.has(coldId)) {
            switches.set(coldId, {
              product,
              name: `Cold Brew ${product.name}`,
              coldBrew: true,
            });
          }
        }
        await this.removeStaleColdBrewSwitches(switches);
      }
      await Promise.all(
        Array.from(switches, ([id, recipe]) =>
          this.syncProductSwitch(id, recipe),
        ),
      );
      this.productSwitches = switches;
      this.switchCatalog = catalog;
    }
    const alerts = status.alertBits?.map(bit => ({
      bit,
      name: catalog?.alertBits[bit] ?? null,
    }));
    await this.publish({
      'info.name': status.name,
      'info.model': status.model,
      'info.module': status.module,
      'info.articleNumber': status.articleNumber,
      'status.productRunning': status.productRunning,
      'status.ready': catalog
        ? (status.alertBits?.includes(13) ?? false)
        : null,
      'status.activeAlerts': alerts ? JSON.stringify(alerts) : null,
      'status.filterChangeNecessary': status.alertBits?.includes(32) ?? false,
      'status.noBeans': status.alertBits?.includes(10) ?? false,
      'status.milkCleaning':
        catalog?.modelId === 'EF545' && status.progress?.code === 0xff,
      'status.milkCleaningNecessary':
        alerts?.some(({ name }) =>
          /^cappu clean(?:ing| alert)$/i.test(name ?? ''),
        ) ?? false,
      'status.payload': status.payload,
      'status.phaseCode': status.progress?.code ?? null,
      'status.phase': status.progress?.phase ?? null,
      'status.dispensed': status.progress?.dispensedMl ?? null,
      'status.target': status.progress?.targetMl ?? null,
      'status.progress': status.progress?.percent ?? null,
      'products.catalogData': catalog
        ? JSON.stringify(
            catalog.products.map(product => ({
              ...product,
              availablePreselections: preselectionOptions(product, catalog).map(
                ({ value }) => value,
              ),
            })),
          )
        : null,
    });
    this.reachable = true;
    await this.setStateChangedAsync('info.reachable', true, true);
    if (
      !this.credentials ||
      status.productRunning ||
      this.operation ||
      this.pairing ||
      this.recentBrew()
    )
      return;

    const now = performance.now();
    if (this.isAuthenticated && now >= this.nextStatisticsRefresh) {
      this.nextStatisticsRefresh = now + STATISTICS_INTERVAL_MS;
      this.startOperation(() => this.runCommand('refreshStatistics'));
    } else if (now >= (this.nextAuthentication ?? 0)) {
      this.authenticationCheck = this.verifyAuthentication();
      try {
        await this.authenticationCheck;
      } finally {
        this.authenticationCheck = undefined;
      }
    }
  }

  private productStates<T extends ProductIdentity>(
    group: 'catalog' | 'counts',
    products: T[],
  ): Map<string, T> {
    const entries = products.map(
      product =>
        [
          `products.${group}.${this.productStateName(product.name)}`,
          product,
        ] as const,
    );
    return new Map(
      entries.map(([id, product]) => {
        const sharedName = entries.some(
          ([otherId, other]) => otherId.toLowerCase() === id.toLowerCase() && other !== product,
        );
        return [
          sharedName ? `${id}__${productId(product.code)}_` : id,
          product,
        ];
      }),
    );
  }

  private productStateName(name: string) {
    return name.replace(/[^a-zA-Z0-9_,-]/gu, '_');
  }

  private async removeLegacyProductName(group: 'catalog' | 'counts', product: ProductIdentity) {
    const oldName = product.name.replace(this.FORBIDDEN_CHARS, '_').replaceAll('.', '_');
    const prefix = `products.${group}.`;
    const isSwitch = group === 'catalog';
    const name = isSwitch ? `Brew ${product.name}` : product.name;
    const role = isSwitch ? 'switch' : 'value';
    if (oldName !== this.productStateName(product.name)) {
      await this.removeLegacyState(prefix + oldName, name, role);
    }
    await this.removeLegacyState(`${prefix}${oldName} (${productId(product.code)})`, name, role);
  }

  private async syncCustomRecipes() {
    const prefix = 'products.custom.';
    const startkey = `${this.namespace}.${prefix}`;
    const { rows: states } = await this.getObjectViewAsync('system', 'state', {
      startkey,
      endkey: `${startkey.slice(0, -1)}/`,
    });
    const seen = new Map<string, string>();
    const rows = this.config.customRecipes;
    for (const row of Array.isArray(rows) ? rows : []) {
      const name = typeof row?.name === 'string' ? row.name.trim() : '';
      if (!name) {
        this.log.warn('Custom drink requires a name');
        continue;
      }
      const requestedId = prefix + this.productStateName(name);
      const collisionKey = requestedId.toLowerCase();
      const existing = states.filter(({ id }) =>
        id.toLowerCase() === `${this.namespace}.${collisionKey}`,
      );
      if (existing.length > 1 || (existing.length === 1 && existing[0].value.native.customRecipe !== true)) {
        this.log.warn(`Custom drink conflicts with existing state IDs: ${name}`);
        continue;
      }
      // Reuse an existing ID on case-only renames so its history stays attached.
      const id = existing[0]?.id.slice(this.namespace.length + 1) ?? requestedId;
      const previousId = seen.get(collisionKey);
      if (previousId) {
        this.customRecipes.delete(previousId);
        this.log.warn(
          `Custom drink names must have distinct state IDs: ${name}`,
        );
        continue;
      }
      seen.set(collisionKey, id);
      try {
        const request = customBrewRequest(row);
        if (!Number.isInteger(request.productCode)) {
          throw new Error('Use a numeric productCode from products.catalogData');
        }
        this.customRecipes.set(id, { name, request });
      } catch (error) {
        this.log.warn(`Custom drink ${name}: ${errorMessage(error)}`);
      }
    }

    for (const { id, value } of states) {
      if (
        id.startsWith(startkey) &&
        value.native.customRecipe === true &&
        !this.customRecipes.has(id.slice(this.namespace.length + 1))
      ) {
        const relativeId = id.slice(this.namespace.length + 1);
        if (value.common.custom || value.common.dontDelete) {
          await this.disableStaleSwitch(relativeId, value);
        } else {
          await this.delObjectAsync(relativeId);
        }
      }
    }

    if (this.customRecipes.size)
      await this.channel('products.custom', 'Custom drinks');
    for (const [id, { name }] of this.customRecipes) {
      await this.state(
        id,
        `Brew ${name}`,
        'boolean',
        'switch',
        { write: true, def: false },
        { customRecipe: true },
      );
      await this.enableBrewSwitch(id, name);
    }
  }

  private async removeStaleColdBrewSwitches(
    switches: ReadonlyMap<string, ProductSwitch>,
  ) {
    const prefix = `${this.namespace}.products.catalog.`;
    const { rows } = await this.getObjectViewAsync('system', 'state', {
      startkey: prefix,
      endkey: `${prefix.slice(0, -1)}/`,
    });
    for (const { id, value } of rows) {
      const relativeId = id.slice(this.namespace.length + 1);
      if (
        id.startsWith(prefix) &&
        value.native.coldBrew === true &&
        !switches.has(relativeId)
      ) {
        if (value.common.custom || value.common.dontDelete) {
          await this.disableStaleSwitch(relativeId, value);
        } else {
          await this.delObjectAsync(relativeId);
        }
      }
    }
  }

  private async syncProductSwitch(id: string, recipe: ProductSwitch) {
    const name = `Brew ${recipe.name}`;
    await this.state(
      id,
      name,
      'boolean',
      'switch',
      { write: true, def: false },
      recipe.coldBrew ? { coldBrew: true } : {},
    );
    await this.enableBrewSwitch(id, recipe.name);

    if (recipe.coldBrew) return;
    await this.removeLegacyProductName('catalog', recipe.product);
    const legacyId = `products.catalog.${productId(recipe.product.code)}`;
    if (id !== legacyId) await this.removeLegacyState(legacyId, name, 'switch');
  }

  private async removeLegacyState(
    legacyId: string,
    name: string,
    role: string,
  ) {
    const legacy = await this.getObjectAsync(legacyId);
    // Preserve user-managed objects and history configuration at old IDs.
    if (
      legacy?.from === `system.adapter.${this.namespace}` &&
      legacy.type === 'state' &&
      (legacy.common.name === name || legacy.common.name === `${name} (inactive)`) &&
      (legacy.common.role === role || (role === 'switch' && legacy.common.role === 'state'))
    ) {
      if (legacy.common.custom || legacy.common.dontDelete) {
        if (role === 'switch') await this.disableStaleSwitch(legacyId, legacy);
      } else {
        await this.delObjectAsync(legacyId);
      }
    }
  }

  private async verifyAuthentication() {
    if (!this.credentials) return;
    let accepted = false;
    try {
      await authenticated(this.machineHost, this.credentials, () => {}, {
        signal: this.lifecycle.signal,
        timeout: 2500,
      });
      accepted = true;
    } catch (error) {
      if (this.lifecycle.signal.aborted) return;
      this.log.debug(`Authentication check: ${errorMessage(error)}`);
    }
    if (this.lifecycle.signal.aborted) return;
    this.isAuthenticated = accepted;
    this.nextAuthentication =
      performance.now() + (accepted ? AUTH_RECHECK_MS : AUTH_RETRY_MS);
    await this.setStateChangedAsync('info.connection', accepted, true);
  }

  private recentBrew() {
    return performance.now() < (this.brewRequestedUntil ?? 0);
  }

  private async publish(values: Record<string, ioBroker.StateValue>) {
    await Promise.all(
      Object.entries(values).map(([id, value]) =>
        this.setStateChangedAsync(id, value, true),
      ),
    );
  }

  private async onMessage(request: ioBroker.Message) {
    if (
      !request?.callback ||
      !/^system\.adapter\.admin\.\d+$/.test(request.from)
    )
      return;
    if (request.command === 'customRecipeOptions') {
      this.sendTo(
        request.from,
        request.command,
        recipeOptions(
          // Before the first successful poll, Admin can use the last detected model.
          this.switchCatalog === undefined
            ? this.lastKnownCatalog
            : this.switchCatalog,
          request.message ?? {},
        ),
        request.callback,
      );
      return;
    }
    if (request.command !== 'pair') return;
    const callback = request.callback;
    const reply = (result: PairingResponse) =>
      this.sendTo(request.from, request.command, result, callback);
    const message: { host?: unknown; setupPin?: unknown } | null | undefined =
      request.message;
    const host = typeof message?.host === 'string' ? message.host.trim() : '';
    const enteredPin = message?.setupPin ?? '';
    if (!host || host.length > 253 || !/^[a-z0-9.-]+$/i.test(host)) {
      return reply({ error: 'Enter the machine IPv4 address or hostname.' });
    }
    if (
      typeof enteredPin !== 'string' ||
      !/^\d{0,16}$/.test(enteredPin.trim())
    ) {
      return reply({
        error:
          'Enter a numeric machine setup PIN or leave it blank if PIN protection is off.',
      });
    }
    const setupPin = enteredPin.trim();
    if (this.pairing || this.operation || this.lifecycle.signal.aborted) {
      return reply({ error: 'The adapter is busy. Try again shortly.' });
    }

    this.pairing = this.pairMachine(host, setupPin);
    try {
      const token = await this.pairing;
      reply({ result: 'paired', native: { host, setupPin, token } });
    } catch (error) {
      if (!this.lifecycle.signal.aborted) reply({ error: errorMessage(error) });
    } finally {
      this.pairing = undefined;
    }
  }

  private async pairMachine(host: string, setupPin: string) {
    // Fit within the 30-second callback limit of older Admin versions.
    const signal = AbortSignal.any([
      this.lifecycle.signal,
      AbortSignal.timeout(26000),
    ]);
    await this.authenticationCheck;
    const status = await pollStatus(host, { signal });
    if (status.productRunning || this.recentBrew()) {
      throw new Error('Wait until the machine is idle before pairing.');
    }
    try {
      return await pair(host, setupPin, { signal, timeout: 22000 });
    } catch (error) {
      if (signal.aborted || errorMessage(error) === 'TCP exchange timed out') {
        throw new Error(
          'Pairing timed out. Confirm the prompt on the machine after clicking Pair.',
        );
      }
      throw error;
    }
  }

  private onCommand(id: string, state: ioBroker.State | null | undefined) {
    const prefix = `${this.namespace}.`;
    if (
      this.lifecycle.signal.aborted ||
      !id.startsWith(prefix) ||
      !state ||
      state.ack
    )
      return;

    const relativeId = id.slice(prefix.length);
    const brewSwitch =
      this.productSwitches?.get(relativeId) ?? this.customRecipes.get(relativeId);
    if (!brewSwitch && !relativeId.startsWith('commands.')) return;
    const command = brewSwitch ? 'brew' : relativeId.slice('commands.'.length);
    if (!isCommand(command)) return;
    if (
      brewSwitch || command !== 'brew' ? state.val !== true : state.val === ''
    )
      return;

    const resetCommand = () =>
      this.setStateAsync(`commands.${command}`, commands[command][3], true);
    if (this.operation || this.pairing) {
      this.log.warn(
        `Ignored ${relativeId} while another request is in progress`,
      );
      if (!brewSwitch)
        resetCommand().catch(error => this.log.error(errorMessage(error)));
      return;
    }

    this.startOperation(async () => {
      try {
        const success = await this.runCommand(command, state.val, brewSwitch);
        if (success && brewSwitch && !this.lifecycle.signal.aborted) {
          const current = await this.getStateAsync(relativeId);
          if (
            current?.val === true &&
            !current.ack &&
            current.ts === state.ts &&
            current.from === state.from
          ) {
            await this.setStateAsync(relativeId, false, true);
          }
        }
      } finally {
        if (!brewSwitch && !this.lifecycle.signal.aborted) await resetCommand();
      }
    });
  }

  private startOperation(action: () => Promise<unknown>) {
    this.operation = action()
      .catch(error => this.log.error(errorMessage(error)))
      .finally(() => {
        this.operation = undefined;
      });
  }

  private async runCommand(
    command: Command,
    value?: ioBroker.StateValue,
    brewSwitch?: BrewSwitch,
  ): Promise<boolean> {
    const options = { signal: this.lifecycle.signal };
    try {
      if (!this.credentials)
        throw new Error('Pair the machine in the adapter settings');
      await this.authenticationCheck;
      const status = await pollStatus(this.machineHost, options);
      const catalog = catalogFor(status.model);
      if (!catalog) throw new Error(`No product catalog for ${status.model}`);
      const recentBrew = this.recentBrew();
      let result;
      if (command === 'brew') {
        if (!status.alertBits?.includes(13) || recentBrew)
          throw new Error('Machine is not ready to brew');
        const productSwitch =
          brewSwitch && 'product' in brewSwitch ? brewSwitch : undefined;
        const switchProduct = productSwitch?.product;
        if (switchProduct && !catalog.products.includes(switchProduct)) {
          throw new Error(
            'The machine model changed. Use a brew switch from the current product catalog',
          );
        }
        const request: BrewRequest = productSwitch
          ? { preselections: productSwitch.coldBrew ? ['coldbrew'] : undefined }
          : brewSwitch && 'request' in brewSwitch
            ? brewSwitch.request
            : parseBrewRequest(String(value));
        const { productCode, ...overrides } = request;
        const product =
          switchProduct ??
          catalog.products.find(entry => entry.code === productCode);
        if (!product)
          throw new Error('Use a productCode from products.catalogData');
        const payload = brewPayload(product, overrides, catalog);
        await authenticated(
          this.machineHost,
          this.credentials,
          async ({ request }) => {
            this.brewRequestedUntil = performance.now() + 3000;
            const reply = await request(
              `@TP:${payload}`,
              /^@(?:tp|an)(?::.*)?$/i,
            );
            if (!/^@tp$/i.test(reply)) {
              throw new Error('Machine rejected the brew request');
            }
          },
          options,
        );
        result = `Machine accepted brew request for ${brewSwitch?.name ?? product.name}`;
      } else if (command === 'stop') {
        if (!status.productRunning && !recentBrew)
          throw new Error('No product is running');
        await authenticated(
          this.machineHost,
          this.credentials,
          ({ send }) => send('@TG:FF'),
          options,
        );
        result = 'Sent stop request';
      } else {
        if (status.productRunning || recentBrew)
          throw new Error('Wait until the machine is idle');
        const stats = await authenticated(
          this.machineHost,
          this.credentials,
          connection => readStatistics(connection, catalog),
          options,
        );
        await this.publishStatistics(stats, catalog);
        result = 'Statistics refreshed';
      }
      await this.setStateAsync('info.commandResult', result, true);
      return true;
    } catch (error) {
      if (this.lifecycle.signal.aborted) return false;
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'JURA_AUTH_REJECTED'
      ) {
        this.isAuthenticated = false;
        this.nextAuthentication = performance.now() + AUTH_RETRY_MS;
        await this.setStateChangedAsync('info.connection', false, true);
      }
      const message = `${command}: ${errorMessage(error)}`;
      this.log.warn(message);
      await this.setStateAsync('info.commandResult', message, true);
      return false;
    }
  }

  private async publishStatistics(stats: Statistics, catalog: MachineCatalog) {
    await this.channel('products.counts', 'Product counters');
    await this.channel('maintenance.percent', 'Maintenance progress');
    await this.channel('maintenance.cycles', 'Maintenance cycle counters');
    const values: Record<string, ioBroker.StateValue> = {};
    const products = productCounters(catalog);
    const countStates = this.productStates('counts', products);
    const counts = new Map(stats.products);
    const catalogChanged = this.countCatalog !== catalog;
    const legacyMaintenance = new Map<string, string>();
    for (const [id, product] of countStates) {
      await this.state(id, product.name, 'number', 'value');
      values[id] = counts.get(product.code) ?? null;
      if (catalogChanged) await this.removeLegacyProductName('counts', product);
    }
    for (const [kind, names, counters, unit] of [
      ['percent', catalog.maintenanceStatusFields, stats.maintenance, '%'],
      ['cycles', catalog.maintenanceCounterFields, stats.cycles, undefined],
    ] as const) {
      for (const [index, name] of names.entries()) {
        const label = name.toLowerCase();
        const prefix = `maintenance.${kind}.`;
        const id =
          prefix + label.replace(/ +([a-z])/g, (_, next) => next.toUpperCase());
        await this.state(id, name, 'number', 'value', unit ? { unit } : {});
        values[id] = counters[index];
        const legacyId = prefix + label.replaceAll(' ', '_');
        if (catalogChanged && legacyId !== id)
          legacyMaintenance.set(legacyId, name);
      }
    }
    await this.publish(values);

    if (catalogChanged) {
      for (const [id, name] of legacyMaintenance) {
        await this.removeLegacyState(id, name, 'value');
      }
      for (const [code] of stats.products) {
        const legacyId = `products.counts.${productId(code)}`;
        const product = products.find(entry => entry.code === code);
        if (product && !countStates.has(legacyId)) {
          await this.removeLegacyState(legacyId, product.name, 'value');
        }
      }
      this.countCatalog = catalog;
    }
  }
}

function createAdapter(options?: JuraAdapterOptions): JuraAdapter {
  return new JuraAdapter(options);
}

if (require.main === module) createAdapter();

export = createAdapter;
