import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CUSTODY_FILES } from './cup-max-recovery-closure.mjs';
import ts from 'typescript';
import { createHash } from 'node:crypto';

export const MEDIA_RECOVERY_TS = Object.freeze([
  ...CUSTODY_FILES.map(n => `src/support/${n}.ts`),
  ...['support-media-auth', 'support-media.controller', 'support-media-download', 'support-media.interceptor',
    'support-media.service', 'support-media-store'].map(n => `src/support/${n}.ts`),
  'src/support/dto/confirm-max-station-contact.dto.ts',
  'src/support/lk2-station.ts', 'src/support/dto/station-event.dto.ts',
  'src/support/support.controller.ts', 'src/support/support.module.ts',
  'src/messenger/messenger.controller.ts', 'src/messenger/messenger.service.ts',
  'src/common/messages/message-attachment.types.ts',
  'src/integrations/viva/viva-request-governor.service.ts',
  'src/integrations/viva/viva-tournaments.service.ts'
]);
export const MEDIA_RECOVERY_SOURCES = Object.freeze([
  ...MEDIA_RECOVERY_TS,
  'client-sdk/phab-admin-panel.js', 'package.json', 'package-lock.json'
]);
const modules = MEDIA_RECOVERY_SOURCES.filter(p => p.startsWith('src/')).map(p => p.slice(4, -3));
const sdk = ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js'];
// The media recovery deliberately retains its reviewed historical SDK. This derivative composes
// main's reviewed UI with the DIRECTION candidate and reproduces the serving floor's panel bundle
// byte-for-byte (6389c79a...), so the recovery pin follows the composed floor bundle instead of
// main's newer-only UI build. Only the exact reviewed SDKs may be paired with the recovery SDK.
export const MEDIA_RECOVERY_SDK_SHA256 = '6389c79a0727d87d9f596695d7d4de2761dec1e615fbafdf9ad5a81dcacbce79';
export const MEDIA_FPR_CANDIDATE_SDK_SHA256 = '3eec0814027643f0c26e15ad68d2f0e9d530eb5688b37ce2b39562eecbed9a65';
// Source #119 adds canonical level controls. The support recovery SDK remains byte-for-byte historical.
export const MEDIA_CUP_LEVEL_CANDIDATE_SDK_SHA256 = 'a8b2ed6c78ebd1c71c53b7e1a70e9dff959d408632a05e13f4afadbd8e329542';
// The reviewed staff-rating journal changes the candidate SDK only. Recovery keeps the historical SDK.
export const MEDIA_CUP_LEVEL_AUDIT_CANDIDATE_SDK_SHA256 = '7290b3cc35883e93981aa6452290c5b8b07a7600b2f1dc97f48ab32cff2a3426';
// Station-scoped rating edits add the acting station to the candidate SDK only.
export const MEDIA_CUP_LEVEL_STATION_CANDIDATE_SDK_SHA256 = '8eeb4c8d6f3ddf26ddb85c8a300065ccd6520468e9aceefa20d0a3bcfa5a1257';
// The tournament mechanics roster updates only the candidate SDK display.
export const MEDIA_CUP_MECHANICS_ROSTER_CANDIDATE_SDK_SHA256 = '49c9a53ba18a04010f4ff9b9c16b949126dbd0a3f445eb00fca7994d1292c06e';
// The 147 release preserves the already deployed tournament scale overlay.
const MEDIA_CUP_147_MECHANICS_ROSTER_SDK_SHA256 = '10ab675d206af455ec0e91bae1fe5c6e5326909a4e910b32f6d5ad6fc6cdc532';
// Viva selection opens the current CUP rating in the candidate SDK.
const MEDIA_CUP_VIVA_RATING_CARD_SDK_SHA256 = '8608e0052bbadd80b40825b1a907e57525e1e78c7298906134a3f135eadedae3';
// Reviewed #230 combines the server-147 location settings with the FPR exception editor.
export const MEDIA_FPR_V5_CANDIDATE_SDK_SHA256 = 'f4ce208352c4b09d1aa5861eda646436dedb675bbed126a171b6d8c678f9fe3c';
const MEDIA_LOCATION_COURTS_147_SDK_SHA256 = 'a80b3f3af64e1cc211f0f774310575ab9be35a2acb5bcd5f691ce3fe8b492663';
// The RBAC role editor renders the live permission catalog; the support recovery SDK stays historical.
const MEDIA_CUP_RBAC_CATALOG_CANDIDATE_SDK_SHA256 = 'f1e4b38095d38bee2caf4ad5f09609b8797e99f7d1aaf87d12d78b06c4de93e8';
export const MEDIA_TOURNAMENT_SCALE_CANDIDATE_SDK_SHA256 = '51282022b440ac642a397b930cda2fac9b094f3dc743516014412d90290c5df8';
export const MEDIA_DIALOG_EXPORT_CANDIDATE_SDK_SHA256 = '4766b09de2c2171a5554840d23911f28727b7de55babb069a63126a1168fac2f';
export const MEDIA_LOCATION_COURTS_CANDIDATE_SDK_SHA256 = 'e111fd00a67e8f67590b9e4ea850526a5537f7c324cdbd3608c1637192be63ee';
export const MEDIA_LEAGUE_EXPORT_CANDIDATE_SDK_SHA256 = 'a71ea120ded8c3013f74047ab2df4efea5f75c0d16416de87f0433651f1a3423';
export const MEDIA_GIFT_CERTIFICATES_CANDIDATE_SDK_SHA256 = 'b42e553738b9b9fefce26d17d6e420241b8a27f843d0d3f268c1ca3b46f37af8';
// This DIRECTION candidate composes the LEVEL admin panel with the gift-certificate delta, so its
// combined SDK is a new reviewed hash; the historical recovery SDK stays pinned separately.
export const MEDIA_CUP_LEVEL_DIRECTION_CANDIDATE_SDK_SHA256 = 'e91a58064bfaf743321ea7ab5a270686e1d2069d16ae440ab16cf629bd8678b0';
// Checkout monitoring adds a read-only analytics view. The media rollback SDK is unchanged.
const MEDIA_CUP_CHECKOUT_PANEL_SHA256 = 'c93814098818efc66ea9f41291e77c3333a415451c9fcd638b94c33f90c32d18';
// The native CUP schedule dispatcher, Marketing grouping and certificate bridge restore update the reviewed candidate SDK only.
export const MEDIA_SCHEDULE_MARKETING_CANDIDATE_SDK_SHA256 = '7cd41f7c16fe29dcdcc9464ac2269460c9891a95f16821ce7f30aad25b839303';
// CL-02 adds a local opt-in tab. The separately loaded preview is absent from the served SDK.
export const MEDIA_CUSTOMER_PREVIEW_CANDIDATE_SDK_SHA256 = 'e262b7740bf84961433c435165cea26f9599fb1e0ae0e8758191d648f559820f';
// CL-01/02 scoped customer console. The historical recovery SDK remains pinned.
// Pass only the pilot mode and expiry to the customer panel. Keep recovery pinned.
// Monthly tournament export changes the candidate only. Keep the historical recovery panel pinned.
export const MEDIA_COMMUNITY_POINTS_CANDIDATE_SDK_SHA256 = 'f66747cd95a6b3220f1dba77bebbc6928c97464fd17acd6916808a1a72b27932';
// C06 adds the optional sales panel. Recovery still serves the historical photo SDK.
export const MEDIA_GAME_SALES_CANDIDATE_SDK_SHA256 = 'c1f26d3e160644afc4b9bf2779e928e55326374a128f17dc4e916de157436f95';
export const MEDIA_GAME_WORKPLACE_CANDIDATE_SDK_SHA256 = '8a8ed5fb440de0ced36ab565599567e0c2cb28ec92c2cdf14258618c00d3301f';
// D10 opens the day schedule on the test-only shift. The recovery SDK stays historical.
export const MEDIA_GAME_ROSTER_LIST_CANDIDATE_SDK_SHA256 = '0150fba9c19b8b86e7d0c4a1195ef5aa6e9526edc13d7c36cbdee3965067322f';
// D08 adds the test-only roster tab and explicit role editor options to the candidate panel.
export const MEDIA_GAME_ROSTER_CANDIDATE_SDK_SHA256 = 'd11556b3b46d787a7210834baca0ac0b460285019ae241015c96b66b716c0230';
export const MEDIA_GAME_MVP1_CANDIDATE_SDK_SHA256 = '8b82d33f6f9086458f0d65fd9aa63c8e2f3accf498077919b260f90d03f67689';
export const MEDIA_CUSTOMER_SHIFT_CANDIDATE_SDK_SHA256 = '8d38f83308dd9926a8e5a9bb8cb01b2bfd11941988827f5fd8a9ed51f3c41d81';
export const MEDIA_CUSTOMER_PILOT_CANDIDATE_SDK_SHA256 = 'bbfb97c0bae72d4efddc32854eea330c4ded313d2ebbbcc9b4a93e64abb636ef';
export const MEDIA_CUSTOMER_DIALOGS_CANDIDATE_SDK_SHA256 = '53550580f0eab565216d10ab4dfd71013c7f4f4ddc2cf0de92e090a017fd59f9';
export const MEDIA_CUSTOMER_TEAM_CANDIDATE_SDK_SHA256 = '87dc3706ac4292b5d5523fa57c1886a943a27370e956eeb949611093bf421850';
export const MEDIA_CUSTOMER_JOURNEY_CANDIDATE_SDK_SHA256 = 'e044553481dbe408bfdf0d59efe43b6b3f777939cdb0320279d283a0b89ca989';
export const MEDIA_CUSTOMER_OVERVIEW_CANDIDATE_SDK_SHA256 = '7f7c1d48100ee6d565beb5c15f55d6fea070d541a8484a3e32cff6a587840f34';
export const MEDIA_CUSTOMER_CONSOLE_CANDIDATE_SDK_SHA256 = 'd02e19caffa677ee8a616fd8929817fd188dc2d439fcc8172366bc971abe7493';
// The station-aware candidate sends reply keys. Recovery keeps the historical UI with LK2 disabled.
export const MEDIA_STATION_DIALOGS_CANDIDATE_SDK_SHA256 = '413817d664be6190de94848e348c13d00e96e6130bf05f86b0a7d91e3b67e517';
// Same organizer-only changes on the repository and server 147 panels. Recovery stays historical.
export const MEDIA_ORGANIZER_CANDIDATE_SDK_SHA256 = 'dd14eb0c1f112c167bfbba236121d12b5e777069b9de97bc3f260f49f71ac8c8';
export const MEDIA_ORGANIZER_147_SDK_SHA256 = '2b815a09461b99661b78133bdebe590edbcfc6a2631ba0ee7dca9ad2b289775d';
// Only the candidate panel adds the Lyubertsy and Zavidovo schedule filters.
export const MEDIA_TOURNAMENT_CLUBS_CANDIDATE_SDK_SHA256 = '19617f098e70521ab8a6482d7583ac83bb2f0ba28b07f20a9d2aa8ce3629c7a5';
const digest = body => createHash('sha256').update(body).digest('hex');

export function verifyMediaRecoveryCandidateHash(name, candidateSha256, recoverySha256) {
  if (sdk.includes(name)) {
    assert.equal(recoverySha256, MEDIA_RECOVERY_SDK_SHA256, 'Media recovery SDK drift');
    assert.ok([
      MEDIA_RECOVERY_SDK_SHA256,
      MEDIA_STATION_DIALOGS_CANDIDATE_SDK_SHA256,
      MEDIA_ORGANIZER_CANDIDATE_SDK_SHA256,
      MEDIA_ORGANIZER_147_SDK_SHA256,
      MEDIA_FPR_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_LEVEL_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_LEVEL_AUDIT_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_LEVEL_STATION_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_MECHANICS_ROSTER_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_147_MECHANICS_ROSTER_SDK_SHA256,
      MEDIA_CUP_VIVA_RATING_CARD_SDK_SHA256,
      MEDIA_LOCATION_COURTS_147_SDK_SHA256,
      MEDIA_CUP_RBAC_CATALOG_CANDIDATE_SDK_SHA256,
      MEDIA_FPR_V5_CANDIDATE_SDK_SHA256,
      MEDIA_TOURNAMENT_SCALE_CANDIDATE_SDK_SHA256,
      MEDIA_DIALOG_EXPORT_CANDIDATE_SDK_SHA256,
      MEDIA_LOCATION_COURTS_CANDIDATE_SDK_SHA256,
      MEDIA_LEAGUE_EXPORT_CANDIDATE_SDK_SHA256,
      MEDIA_GIFT_CERTIFICATES_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_CHECKOUT_PANEL_SHA256,
      MEDIA_CUP_LEVEL_DIRECTION_CANDIDATE_SDK_SHA256,
      MEDIA_SCHEDULE_MARKETING_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_PREVIEW_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_CONSOLE_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_OVERVIEW_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_JOURNEY_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_TEAM_CANDIDATE_SDK_SHA256,
      MEDIA_GAME_SALES_CANDIDATE_SDK_SHA256,
      MEDIA_GAME_WORKPLACE_CANDIDATE_SDK_SHA256,
      MEDIA_GAME_MVP1_CANDIDATE_SDK_SHA256,
      MEDIA_GAME_ROSTER_CANDIDATE_SDK_SHA256,
      MEDIA_GAME_ROSTER_LIST_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_DIALOGS_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_PILOT_CANDIDATE_SDK_SHA256,
      MEDIA_COMMUNITY_POINTS_CANDIDATE_SDK_SHA256,
      MEDIA_TOURNAMENT_CLUBS_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_SHIFT_CANDIDATE_SDK_SHA256
    ].includes(candidateSha256), 'Unreviewed candidate SDK drift');
    return;
  }
  assert.equal(candidateSha256, recoverySha256, 'Candidate/media recovery compiled closure mismatch');
}

function canonicalDeclaration(body) {
  const file = ts.createSourceFile('declaration.d.ts', body, ts.ScriptTarget.Latest, true);
  assert.equal(file.parseDiagnostics.length, 0, 'Invalid recovery declaration');
  const printer = ts.createPrinter({ removeComments: true });
  const result = ts.transform(file, [context => node => {
    const visit = current => {
      const visited = ts.visitEachChild(current, visit, context);
      if (!ts.isUnionTypeNode(visited)) return visited;
      const types = [...visited.types].sort((a, b) => printer.printNode(ts.EmitHint.Unspecified, a, file)
        .localeCompare(printer.printNode(ts.EmitHint.Unspecified, b, file)));
      return ts.factory.updateUnionTypeNode(visited, types);
    };
    return ts.visitNode(node, visit);
  }]);
  try { return printer.printFile(result.transformed[0]); } finally { result.dispose(); }
}

/** Additional imports can reorder inferred type unions. Keep unrelated declaration bytes exact,
 * but only after AST equivalence (union order only) has been proved. Executables never qualify. */
export function restoreEquivalentRecoveryDeclarations(before, derivedDist) {
  const restored = [];
  for (const [name, body] of before) {
    if (modules.some(m => name === m + '.d.ts')) continue;
    const file = path.join(derivedDist, name), next = fs.readFileSync(file);
    if (body.equals(next)) continue;
    assert.equal(canonicalDeclaration(body.toString()), canonicalDeclaration(next.toString()), 'Unrelated declaration semantics changed');
    fs.writeFileSync(file, body); restored.push(name);
  }
  return restored;
}

export function verifyMediaRecoverySources(source, derived, changed) {
  assert.deepEqual([...changed].sort(), [...MEDIA_RECOVERY_SOURCES].sort(), 'Media recovery source closure expanded or incomplete');
  for (const name of changed) {
    const candidate = fs.readFileSync(path.join(source, name)), recovery = fs.readFileSync(path.join(derived, name));
    if (name === 'client-sdk/phab-admin-panel.js') verifyMediaRecoveryCandidateHash(name, digest(candidate), digest(recovery));
    else assert.ok(candidate.equals(recovery), 'Media recovery source drift: ' + name);
  }
}
export function verifyMediaRecoveryCompilation(beforeRows, after) {
  const before = new Map(beforeRows.map(r => [r.path, r]));
  assert.ok(beforeRows.every(r => after.some(x => x.path === r.path)), 'Media recovery removed baseline file');
  const changed = after.filter(r => JSON.stringify(r) !== JSON.stringify(before.get(r.path)));
  const allowed = new Set([...modules.flatMap(m => ['js', 'd.ts', 'js.map'].map(ext => `${m}.${ext}`)), ...sdk]);
  assert.ok(changed.every(r => allowed.has(r.path)), 'Media recovery compiled closure expanded');
  const executable = changed.filter(r => r.path.endsWith('.js'));
  const required = [...modules.filter(m => m !== 'common/messages/message-attachment.types').map(m => m + '.js'), ...sdk].sort();
  assert.deepEqual(executable.map(r => r.path).sort(), required, 'Media recovery reader/custody closure incomplete');
  return executable;
}
