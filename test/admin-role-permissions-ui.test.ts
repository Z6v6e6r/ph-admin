import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ADMIN_PERMISSION_KEYS,
  DEFAULT_ROLE_PERMISSIONS
} from '../src/common/rbac/permissions';
import { Role } from '../src/common/rbac/role.enum';

const PANEL_PATH = join(process.cwd(), 'client-sdk', 'phab-admin-panel.js');

function parsePanelPermissionOptions(source: string): Array<{ key: string; label: string }> {
  const block = source.match(/var ADMIN_PERMISSION_OPTIONS = \[([\s\S]*?)\n  \];/);
  assert.ok(block, 'ADMIN_PERMISSION_OPTIONS must exist in the admin panel');
  const options: Array<{ key: string; label: string }> = [];
  const row = /^\s{4}\['([^']+)',\s*'([^']*)'\]/gm;
  let match: RegExpExecArray | null;
  while ((match = row.exec(block[1])) !== null) {
    options.push({ key: match[1], label: match[2] });
  }
  return options;
}

function main(): void {
  const panel = readFileSync(PANEL_PATH, 'utf8');
  const options = parsePanelPermissionOptions(panel);
  const keys = options.map((option) => option.key);
  const unique = new Set(keys);
  assert.equal(unique.size, keys.length, 'role editor permission options must be unique');

  // The role editor rebuilds a role from the checked options on save. Every
  // server catalog key must therefore be visible, otherwise opening and saving
  // an existing role silently strips that grant.
  for (const key of ADMIN_PERMISSION_KEYS) {
    assert.ok(unique.has(String(key)), 'admin panel role editor is missing ' + key);
  }
  // The static list is the fallback rendered when /auth/permissions is
  // unavailable. A key the server does not know would make a role save fail
  // with 400, so the fallback must match the server catalog exactly.
  assert.deepEqual(
    [...unique].sort(),
    [...ADMIN_PERMISSION_KEYS].sort(),
    'admin panel role editor permission options must match the server catalog'
  );

  for (const option of options) {
    assert.match(option.label, /[А-Яа-яЁё]/, 'permission label must be in Russian: ' + option.key);
  }

  // D08 grants are independent and require an explicit assignment on both sides.
  for (const key of ['game_sales.roster.read', 'game_sales.roster.invite']) {
    assert.ok(unique.has(key), 'missing roster permission ' + key);
    for (const [role, grants] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      assert.equal(grants.includes(key), false, 'implicit roster grant for ' + role);
    }
  }

  const trainingRead = options.find((option) => option.key === 'training-restrictions:read');
  assert.ok(trainingRead, 'training-restrictions:read must be selectable in the role editor');
  assert.equal(trainingRead!.label, 'Ограничения тренировок — просмотр');

  // MANAGER may receive the read grant, but the default role must not silently
  // grow write or game-write rights.
  assert.ok(
    DEFAULT_ROLE_PERMISSIONS[Role.MANAGER].includes('training-restrictions:read'),
    'MANAGER default must keep training-restrictions:read'
  );
  assert.equal(DEFAULT_ROLE_PERMISSIONS[Role.MANAGER].includes('training-restrictions:write'), false);
  assert.equal(DEFAULT_ROLE_PERMISSIONS[Role.MANAGER].includes('game-restrictions:write'), false);

  // The fallback list is only one half of the contract: the editor must prefer
  // the live /auth/permissions catalog so a release with a different catalog
  // never shows an unsupported permission or silently strips a supported one.
  assert.ok(
    panel.includes("return request('/auth/permissions', 'GET');"),
    'admin panel must request the live permission catalog'
  );
  assert.ok(
    panel.includes('state.settings.permissionCatalog'),
    'role editor must render the live permission catalog'
  );
  assert.ok(
    panel.includes('normalizePermissionCatalog(adminPermissionsResponse.catalog)'),
    'settings loader must normalize the live permission catalog'
  );
  assert.match(
    panel,
    /\? state\.settings\.permissionCatalog\s*\n\s*: ADMIN_PERMISSION_OPTIONS/,
    'role editor must fall back to the static list when the catalog is unavailable'
  );
  assert.ok(
    panel.includes('var permissions = mergeRolePermissions('),
    'role save must use the permission merge helper'
  );

  // Execute the real normalization helper: the live catalog decides which keys
  // are selectable, while known keys keep the panel's short Russian labels.
  const labels: Record<string, string> = {};
  for (const option of options) {
    labels[option.key] = option.label;
  }
  const helperSource = panel.match(/function normalizePermissionCatalog\(catalog\) \{[\s\S]*?\n  \}/);
  assert.ok(helperSource, 'normalizePermissionCatalog helper must exist');
  const normalize = new Function(
    'ADMIN_PERMISSION_LABELS',
    helperSource![0] + '; return normalizePermissionCatalog;'
  )(labels) as (catalog: unknown) => Array<[string, string]>;

  assert.deepEqual(
    normalize([
      { key: 'training-restrictions:read', label: 'Серверная подпись' },
      { key: 'game-restrictions:read', label: 'Серверная подпись 2' },
      { key: 'training-restrictions:read', label: 'Дубль' },
      { key: '', label: 'Пусто' },
      { key: 'future:permission', label: 'Будущее право' }
    ]),
    [
      ['training-restrictions:read', 'Ограничения тренировок — просмотр'],
      ['game-restrictions:read', 'Ограничения игр — просмотр'],
      ['future:permission', 'Будущее право']
    ]
  );

  // Execute the real save helper: a rendered checkbox can remove a grant, but
  // a stored grant that the current catalog does not render must survive.
  const mergeSource = panel.match(
    /function mergeRolePermissions\(selectedPermissions, permissionOptions, checkedPermissions\) \{[\s\S]*?\n  \}/
  );
  assert.ok(mergeSource, 'mergeRolePermissions helper must exist');
  const merge = new Function(
    mergeSource![0] + '; return mergeRolePermissions;'
  )() as (
    selected: string[],
    options: Array<[string, string]>,
    checked: string[]
  ) => string[];

  assert.deepEqual(
    merge(
      ['games:read', 'settings:read', 'training-restrictions:write'],
      [
        ['games:read', 'Игры — чтение'],
        ['settings:read', 'Настройки — просмотр']
      ],
      ['settings:read', 'training-restrictions:read']
    ),
    ['training-restrictions:write', 'settings:read', 'training-restrictions:read']
  );
  assert.deepEqual(merge(['*'], [], []), ['*']);

  console.log('admin-role-permissions-ui: ok');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
