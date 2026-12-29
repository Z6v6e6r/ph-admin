import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const panel = readFileSync('client-sdk/phab-admin-panel.js', 'utf8');
function section(start, end) {
  const offset = panel.indexOf('function ' + start + '(');
  const limit = panel.indexOf('function ' + end + '(', offset);
  assert.ok(offset >= 0 && limit > offset);
  return panel.slice(offset, limit);
}

function filters(scope, legacy = [], allowed = true) {
  const cfg = { stationIds: legacy, permissionStationScopes: scope === undefined ? {} : { 'tournaments:read': scope } };
  const state = { tournaments: [] };
  const api = runInNewContext([
    section('buildTournamentStationFilterValue', 'buildTournamentDirectionFilterLabel'),
    section('parseTournamentFilterTimestamp', 'clampTournamentsPage'),
    '({ options: getTournamentStationFilterOptions, rows: getFilteredTournaments })'
  ].join('\n'), {
    cfg, state, canAccessTournaments: () => allowed, normalizeArray: value => Array.isArray(value) ? value : [],
    getStationNameFromSettings: () => '', isUuidLikeStationLabel: () => false
  });
  return { state, ...api, labels: () => Array.from(api.options(), item => item.label) };
}

test('empty CUP calendar respects read scope, including an explicit empty grant and legacy station IDs', () => {
  assert.deepEqual(filters(null, ['other']).labels(), ['Все станции', 'Завидово', 'Люберцы']);
  assert.deepEqual(filters([], ['Lyubertsy']).labels(), ['Все станции']);
  assert.deepEqual(filters(['Завидово'], ['Lyubertsy']).labels(), ['Все станции', 'Завидово']);
  assert.deepEqual(filters(undefined, ['Lyubertsy']).labels(), ['Все станции', 'Люберцы']);
  assert.deepEqual(filters(null, [], false).labels(), ['Все станции']);
});

test('club selection survives empty dates and matches Viva, local and name-only rows without changing export keys', () => {
  const ui = filters(null);
  const z = ui.options().find(item => item.label === 'Завидово');
  ui.state.tournamentsFilterStation = z.value;
  assert.equal(ui.rows().length, 0);
  ui.state.tournaments = [
    { studioId: '35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9' },
    { studioName: 'Завидово' }, { studioId: 'Zavidovo' },
    { studioName: 'Люберцы' }, { studioId: 'other', studioName: 'Сочи' }
  ];
  assert.equal(ui.rows().length, 3);
  assert.deepEqual(ui.labels(), ['Все станции', 'Завидово', 'Люберцы', 'Сочи']);
  assert.equal(ui.options([]).length, 1);
  assert.equal(ui.options([{ studioName: 'Завидово' }])[1].value, 'name:завидово');
});
