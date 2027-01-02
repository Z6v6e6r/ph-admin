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
  { key: 'settings:read', label: 'Настройки: просмотр' },
  { key: 'settings:write', label: 'Настройки: изменение' },
  { key: 'gift-certificates:read', label: 'Сертификаты: просмотр каталога' },
  { key: 'gift-certificates:manage', label: 'Сертификаты: черновики и изображения' },
  { key: 'gift-certificates:publish', label: 'Сертификаты: публикация каталога' },
  { key: 'gift-certificates:check', label: 'Сертификаты: проверка по коду' },
  { key: 'gift-certificates:activate', label: 'Сертификаты: активация' },
  { key: 'gift-certificates:configure', label: 'Сертификаты: настройка и публикация каталога' },
  { key: 'gift-certificates:analytics:read', label: 'Сертификаты: просмотр аналитики' },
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
  { key: 'schedule:read', label: 'Расписание: просмотр' },
  { key: 'schedule:write', label: 'Расписание: создание и изменение событий' },
  { key: 'schedule:cancel', label: 'Расписание: отмена событий' },
  { key: 'game_sales.roster.read', label: 'Продажи игр · посмотреть состав открытой игры' },
  { key: 'game_sales.roster.invite', label: 'Продажи игр · пригласить первого из очереди' },
  { key: 'game_sales.shift.read', label: 'Продажи игр · посмотреть смену' },
  { key: 'game_sales.attendance.write', label: 'Продажи игр · отметить явку и услугу' },
  { key: 'game_sales.attendance.correct', label: 'Продажи игр · исправить отметку по основанию' },
  { key: 'game_sales.reports.read', label: 'Продажи игр · посмотреть сверку дня' },
  { key: 'game_sales.reports.export', label: 'Продажи игр · выгрузить реестр' },
  { key: 'game_sales.refund.read', label: 'Продажи игр · посмотреть возвраты' },
  { key: 'game_sales.refund.request', label: 'Продажи игр · запросить возврат' },
  { key: 'game_sales.refund.decide', label: 'Продажи игр · принять решение о возврате' },
  { key: 'game_sales.refund.record', label: 'Продажи игр · записать подтверждение банка' },
  { key: 'game_sales.refund.verify', label: 'Продажи игр · независимо проверить возврат' },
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
  [Role.TOURNAMENT_MANAGER]: ['tournaments:read', 'tournaments:write', 'games:read', 'dialogs:read', 'schedule:read'],
  [Role.GAME_MANAGER]: ['games:read', 'games:write', 'tournaments:read', 'dialogs:read', 'schedule:read'],
  [Role.STATION_ADMIN]: [
    'dialogs:read',
    'dialogs:write',
    'games:read',
    'tournaments:read',
    'player-ratings:read',
    'player-ratings:write',
    'schedule:read',
    'schedule:write',
    'schedule:cancel'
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
    'schedule:read',
    'schedule:write',
    'schedule:cancel',
    'advertising:read',
    'advertising:write'
  ],
  [Role.SUPPORT]: ['dialogs:read', 'dialogs:write', 'games:read', 'tournaments:read', 'schedule:read'],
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

export const GIFT_CATALOG_PERMISSIONS = {
  read: 'gift-certificates:read',
  manage: 'gift-certificates:manage',
  publish: 'gift-certificates:publish'
} as const satisfies Record<string, AdminPermission>;

export const giftCatalogAccess = (user: RequestUser | undefined) => {
  const allowed = (permission: GiftCertificatePermission) =>
    Boolean(user && hasTenantGiftCertificatePermission(user, permission));
  const manage = allowed(GIFT_CATALOG_PERMISSIONS.manage);
  const publish = allowed(GIFT_CATALOG_PERMISSIONS.publish);
  return { read: allowed(GIFT_CATALOG_PERMISSIONS.read) || manage || publish, manage, publish };
};
export const GIFT_CERTIFICATE_PERMISSIONS = {
  check: 'gift-certificates:check',
  activate: 'gift-certificates:activate',
  configure: 'gift-certificates:configure',
  analytics: 'gift-certificates:analytics:read'
} as const satisfies Record<string, AdminPermission>;

export const GIFT_TENANT_PERMISSIONS = {
  ...GIFT_CATALOG_PERMISSIONS,
  ...GIFT_CERTIFICATE_PERMISSIONS
} as const;

type GiftCertificatePermission = (typeof GIFT_TENANT_PERMISSIONS)[keyof typeof GIFT_TENANT_PERMISSIONS];

/** Certificate operations currently cover the entire tenant, without a station filter. */
export function hasTenantGiftCertificatePermission(
  user: RequestUser,
  permission: GiftCertificatePermission
): boolean {
  return hasAdminPermission(user.permissions, permission) &&
    user.permissionStationScopes?.[permission] === null;
}

// Computed only from the built-in superadmin role and the persisted account cap.
export const GIFT_SALES_SCOPE = 'gift-certificates:super-admin-sales';

export function giftCertificateAccess(user: RequestUser) {
  const sales = user.permissionStationScopes?.[GIFT_SALES_SCOPE] === null;
  return {
    check: hasTenantGiftCertificatePermission(user, GIFT_CERTIFICATE_PERMISSIONS.check),
    activate: hasTenantGiftCertificatePermission(user, GIFT_CERTIFICATE_PERMISSIONS.activate),
    configure: hasTenantGiftCertificatePermission(user, GIFT_CERTIFICATE_PERMISSIONS.configure),
    analytics: hasTenantGiftCertificatePermission(user, GIFT_CERTIFICATE_PERMISSIONS.analytics),
    salesRead: sales,
    salesCopy: sales
  };
}
