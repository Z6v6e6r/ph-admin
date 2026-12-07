import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Request, Response } from 'express';
import { AuthService } from '../src/auth/auth.service';
import { Role } from '../src/common/rbac/role.enum';
import { UiController } from '../src/ui/ui.controller';

const piterAdmin = {
  id: 'admin-piter',
  login: 'admin_piter',
  roles: [Role.STATION_ADMIN],
  roleIds: [Role.STATION_ADMIN],
  permissions: ['dialogs:read', 'dialogs:write', 'games:read', 'tournaments:read'],
  permissionStationScopes: {
    'dialogs:read': ['Piter'],
    'dialogs:write': ['Piter'],
    'games:read': ['Piter'],
    'tournaments:read': ['Piter']
  },
  stationIds: ['Piter'],
  connectorRoutes: ['MAX_BOT', 'LK_WEB_MESSENGER'],
  authSource: 'token' as const
};

function createResponseCapture(): {
  response: Response;
  getHtml: () => string;
  getRedirect: () => string | null;
  getHeader: (name: string) => string | undefined;
} {
  let html = '';
  let redirect: string | null = null;
  const headers = new Map<string, string>();
  const response = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
    send(payload: string) {
      html = payload;
      return this;
    },
    redirect(url: string) {
      redirect = url;
      return this;
    }
  } as unknown as Response;
  return {
    response,
    getHtml: () => html,
    getRedirect: () => redirect,
    getHeader: (name: string) => headers.get(name.toLowerCase())
  };
}

function createRequest(): Request {
  return {
    protocol: 'https',
    originalUrl: '/api/ui/admin',
    get: (name: string) => (name.toLowerCase() === 'host' ? 'padlhub.su' : undefined),
    headers: {}
  } as unknown as Request;
}

function parseAdminConfig(html: string): Record<string, unknown> {
  const match = html.match(/window\.__PHAB_ADMIN_CONFIG__ = (\{.*\});/);
  assert.ok(match?.[1], 'admin page must embed a config object');
  return JSON.parse(match[1]) as Record<string, unknown>;
}

async function main(): Promise<void> {
  let resolvedUser: any = piterAdmin;
  const authService = {
    isEnabled: () => true,
    resolveUserFromRequest: async () => ({ user: resolvedUser, source: 'token' as const }),
    hasStaffAccess: () => true
  } as unknown as AuthService;
  const controller = new UiController(authService);
  process.env.TRAINING_RESTRICTIONS_ADMIN_ENABLED = 'true';
  process.env.GAME_RESTRICTIONS_ADMIN_ENABLED = 'true';

  const loginCapture = createResponseCapture();
  controller.adminLogin(createRequest(), loginCapture.response, {});
  const loginHtml = loginCapture.getHtml();
  assert.match(loginHtml, /localStorage\.removeItem\('phab_admin_token'\)/);
  assert.doesNotMatch(loginHtml, /localStorage\.setItem\('phab_admin_token'/);

  const panelCapture = createResponseCapture();
  await controller.adminPanel(createRequest(), panelCapture.response, {
    authToken: 'stale-superadmin-token'
  });
  assert.equal(panelCapture.getRedirect(), null);
  const config = parseAdminConfig(panelCapture.getHtml());
  assert.equal(config.cookieAuthOnly, true);
  assert.equal(config.authToken, undefined);
  assert.equal(config.trainingRestrictionsAdminEnabled, true);
  assert.equal(config.gameRestrictionsAdminEnabled, true);
  assert.equal(config.userId, piterAdmin.id);
  assert.deepEqual(config.roles, [Role.STATION_ADMIN]);
  assert.deepEqual(config.permissions, piterAdmin.permissions);
  assert.deepEqual(config.stationIds, ['Piter']);
  assert.deepEqual(config.permissionStationScopes, piterAdmin.permissionStationScopes);
  assert.deepEqual(config.connectorRoutes, ['MAX_BOT', 'LK_WEB_MESSENGER']);
  assert.equal(panelCapture.getHeader('cache-control'), 'private, no-store');
  assert.equal(panelCapture.getHeader('referrer-policy'), 'no-referrer');
  assert.equal(panelCapture.getHeader('vary'), 'Cookie, Authorization');

  // FINDING-001: the game flag must reach the bootstrap with the documented truthy set, while
  // absent/false/invalid values stay OFF and the flag never changes TRAINING/player-rating gating.
  const configWithGameFlag = async (
    value: string | undefined
  ): Promise<Record<string, unknown>> => {
    if (value === undefined) {
      delete process.env.GAME_RESTRICTIONS_ADMIN_ENABLED;
    } else {
      process.env.GAME_RESTRICTIONS_ADMIN_ENABLED = value;
    }
    const capture = createResponseCapture();
    await controller.adminPanel(createRequest(), capture.response, {});
    return parseAdminConfig(capture.getHtml());
  };
  assert.equal((await configWithGameFlag('false')).gameRestrictionsAdminEnabled, false);
  assert.equal((await configWithGameFlag(undefined)).gameRestrictionsAdminEnabled, false);
  assert.equal((await configWithGameFlag('off')).gameRestrictionsAdminEnabled, false);
  assert.equal((await configWithGameFlag('maybe')).gameRestrictionsAdminEnabled, false);
  for (const enabledValue of ['1', 'true', 'yes', 'on', ' TRUE ']) {
    const matrixConfig = await configWithGameFlag(enabledValue);
    assert.equal(
      matrixConfig.gameRestrictionsAdminEnabled,
      true,
      `GAME_RESTRICTIONS_ADMIN_ENABLED=${enabledValue}`
    );
    assert.equal(matrixConfig.trainingRestrictionsAdminEnabled, true);
    assert.equal(
      matrixConfig.playerRatingAdminEnabled,
      String(process.env.PLAYER_RATING_ADMIN_ENABLED ?? '').trim().toLowerCase() === 'true'
    );
  }
  process.env.GAME_RESTRICTIONS_ADMIN_ENABLED = 'true';

  // The flag only exposes the tab. The client SDK still gates reads/writes on RBAC, and it
  // mounts only inside the player-ratings parent section, so visibility is not bypassed.
  const gameRestrictionsClientSource = readFileSync(
    resolve(process.cwd(), 'client-sdk/phab-training-restrictions-admin.js'),
    'utf8'
  );
  assert.match(
    gameRestrictionsClientSource,
    /var gamesEnabled = Boolean\(cfg\.gameRestrictionsAdminEnabled\);/
  );
  assert.match(
    gameRestrictionsClientSource,
    /var canReadGames = gamesEnabled &&\s*\(isSuperAdmin \|\| permissions\.indexOf\('game-restrictions:read'\) >= 0\);/
  );
  assert.match(
    gameRestrictionsClientSource,
    /var canWriteGames = gamesEnabled &&\s*\(isSuperAdmin \|\| permissions\.indexOf\('game-restrictions:write'\) >= 0\);/
  );
  assert.match(gameRestrictionsClientSource, /if \(!canReadTraining && !canReadGames\) return;/);
  assert.match(
    gameRestrictionsClientSource,
    /var shell = root && root\.querySelector\('\.phab-admin-player-ratings-section'\);/
  );
  assert.match(gameRestrictionsClientSource, /if \(!root \|\| !shell\) \{/);
  const gameRestrictionsControllerSource = readFileSync(
    resolve(process.cwd(), 'src/game-restrictions/game-restrictions.controller.ts'),
    'utf8'
  );
  assert.match(gameRestrictionsControllerSource, /@Permissions\('game-restrictions:read'\)/);
  assert.match(gameRestrictionsControllerSource, /@Permissions\('game-restrictions:write'\)/);

  resolvedUser = {
    id: 'manager-revoked',
    login: 'manager_revoked',
    roles: [Role.MANAGER],
    roleIds: [Role.MANAGER],
    permissions: [],
    stationIds: [],
    connectorRoutes: [],
    authSource: 'token'
  };
  const revokedManagerCapture = createResponseCapture();
  await controller.adminPanel(createRequest(), revokedManagerCapture.response, {});
  const revokedManagerConfig = parseAdminConfig(revokedManagerCapture.getHtml());
  assert.ok(Object.prototype.hasOwnProperty.call(revokedManagerConfig, 'permissions'));
  assert.deepEqual(revokedManagerConfig.permissions, []);

  const legacyController = new UiController({
    isEnabled: () => false,
    resolveUserFromRequest: async () => ({ source: 'anonymous' as const }),
    hasStaffAccess: () => false
  } as unknown as AuthService);
  const legacyCapture = createResponseCapture();
  await legacyController.adminPanel(createRequest(), legacyCapture.response, {
    roles: Role.MANAGER
  });
  const legacyConfig = parseAdminConfig(legacyCapture.getHtml());
  assert.deepEqual(legacyConfig.roles, [Role.MANAGER]);
  assert.equal(
    Object.prototype.hasOwnProperty.call(legacyConfig, 'permissions'),
    false,
    'legacy local mode must omit permissions so role fallback remains explicit'
  );

  const clientSource = readFileSync(
    resolve(process.cwd(), 'client-sdk/phab-admin-panel.js'),
    'utf8'
  );
  assert.match(clientSource, /cookieAuthOnly: false/);
  assert.match(
    clientSource,
    /if \(cfg\.cookieAuthOnly\) \{\s*cfg\.authToken = '';[\s\S]*?localStorage\.removeItem\('phab_admin_token'\)/
  );
  assert.match(
    clientSource,
    /else if \(!cfg\.authToken\) \{[\s\S]*?localStorage\.getItem\('phab_admin_token'\)/
  );

  console.log('Admin UI cookie-only auth isolation test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
