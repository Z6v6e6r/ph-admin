import { Role } from './role.enum';
import { RequestUser } from './request-user.interface';

export const ADMIN_PERMISSION_CATALOG = [
  { key: 'traffic:read', label: 'Трафик и карантин: просмотр (все станции)' },
  { key: 'traffic:write', label: 'Карантин IP: управление (все станции)' },
  { key: 'dialogs:read', label: 'Диалоги: чтение' },
  { key: 'dialogs:write', label: 'Диалоги: ответы и изменение статуса' },
  { key: 'games:read', label: 'Игры: чтение' },
  { key: 'games:write', label: 'Игры: изменения и публикация' },
  { key: 'tournaments:read', label: 'Турниры: чтение' },
  { key: 'tournaments:write', label: 'Турниры: создание и изменения' },
  { key: 'tournaments:residency:link', label: 'Турниры: сверка записи Дня резидента' },
  { key: 'settings:read', label: 'Настройки: просмотр' },
  { key: 'settings:write', label: 'Настройки: изменение' },
  { key: 'admin-users:read', label: 'Админы и управляющие: просмотр' },
  { key: 'admin-users:write', label: 'Админы и управляющие: изменение' },
  { key: 'access:manage', label: 'Роли и права доступа: изменение' },
  { key: 'audit:read', label: 'Журнал действий: просмотр' },
  { key: 'player-ratings:read', label: 'Уровни игроков: просмотр' },
  { key: 'player-ratings:write', label: 'Уровни игроков: изменение' },
  { key: 'training-restrictions:read', label: 'Ограничения тренировок: просмотр' },
  { key: 'training-restrictions:write', label: 'Ограничения тренировок: изменение' },
  { key: 'game-restrictions:read', label: 'Ограничения игр: просмотр' },
  { key: 'game-restrictions:write', label: 'Ограничения игр: изменение' },
  { key: 'advertising:read', label: 'Реклама: просмотр' },
  { key: 'advertising:write', label: 'Реклама: изменение' },
  { key: 'qr:read', label: 'QR-коды: просмотр, статистика и выгрузка изображения' },
  { key: 'qr:manage', label: 'QR-коды: создание, изменение назначения и архивирование' },
  { key: 'subscriptions:read', label: 'Подписки: просмотр' },
  { key: 'subscriptions:catalog:write', label: 'Подписки: типы и правила' },
  { key: 'subscriptions:publication:write', label: 'Подписки: публикация правил' },
  { key: 'subscriptions:release:write', label: 'Подписки: программы выпуска' },
  { key: 'subscriptions:instances:read', label: 'Подписки: экземпляры клиентов' },
  { key: 'subscriptions:instances:manage', label: 'Подписки: управление экземплярами' },
  { key: 'subscriptions:financial:write', label: 'Подписки: возвраты и финансовые операции' },
  { key: 'subscriptions:analytics:read', label: 'Подписки: аналитика' },
  { key: 'subscriptions:analytics:export', label: 'Подписки: экспорт аналитики и PII' },
  { key: 'resident-services:read', label: 'Резидентские услуги: журнал и выдачи' },
  { key: 'resident-services:issue', label: 'Резидентские услуги: проверка пропуска и выдача' },
  { key: 'resident-services:return', label: 'Резидентские услуги: приём возврата' },
  { key: 'resident-services:configure', label: 'Резидентские услуги: настройка преимуществ' }
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSION_CATALOG)[number]['key'];

export const ADMIN_PERMISSION_KEYS = ADMIN_PERMISSION_CATALOG.map((item) => item.key);

export const DEFAULT_ROLE_PERMISSIONS: Record<Role, string[]> = {
  [Role.SUPER_ADMIN]: ['*'],
  [Role.TOURNAMENT_MANAGER]: ['tournaments:read', 'tournaments:write', 'games:read', 'dialogs:read'],
  [Role.GAME_MANAGER]: ['games:read', 'games:write', 'tournaments:read', 'dialogs:read'],
  [Role.STATION_ADMIN]: [
    'dialogs:read',
    'dialogs:write',
    'games:read',
    'tournaments:read',
    'player-ratings:read',
    'player-ratings:write'
  ],
  [Role.MANAGER]: [
    'dialogs:read',
    'dialogs:write',
    'games:read',
    'games:write',
    'tournaments:read',
    'tournaments:write',
    'settings:read',
    'settings:write',
    'admin-users:read',
    'audit:read',
    'player-ratings:read',
    'player-ratings:write',
    'training-restrictions:read',
    'game-restrictions:read',
    'advertising:read',
    'advertising:write'
  ],
  [Role.SUPPORT]: ['dialogs:read', 'dialogs:write', 'games:read', 'tournaments:read'],
  [Role.CLIENT]: []
};

export const hasAdminPermission = (
  permissions: readonly string[] | undefined,
  permission: string
): boolean => Boolean(permissions?.includes('*') || permissions?.includes(permission));

/**
 * Resolves a station cap for one permission. Legacy/header users do not carry
 * per-permission scopes, so their existing stationIds remain the fallback.
 */
export const getStationScopeForPermission = (
  user: RequestUser | undefined,
  permission: string
): string[] | null => {
  if (!user) {
    return null;
  }
  const scoped = user.permissionStationScopes?.[permission];
  if (scoped !== undefined) {
    return scoped;
  }
  return user.stationIds.length > 0 ? user.stationIds : null;
};
