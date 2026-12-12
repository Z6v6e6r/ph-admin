import { lstat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { parseInn } from '../src/legal-entities/legal-entities.model';
import { LegalEntitiesRepository } from '../src/legal-entities/legal-entities.repository';
import { giftTestProfile } from '../src/legal-entities/gift-test-profile-export';

async function main() {
  const [target, ...bindings] = process.argv.slice(2);
  if (!target || !isAbsolute(target) || !bindings.length || bindings.length > 2 ||
      process.env.GIFT_TEST_PROFILE_ATTESTATION !== 'isolated-test-merchant-and-cashbox-verified') {
    throw new Error('Нужно подтвердить тестовые терминалы и кассы и выбрать путь снимка и привязки bank:route:inn.');
  }
  const directory = await lstat(dirname(target));
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()) {
    throw new Error('Каталог снимка должен принадлежать оператору и быть закрыт для остальных пользователей.');
  }
  const settings = bindings.map(binding => {
    const match = /^(alfa|tbank):(bank|direct):(\d{10}|\d{12})$/.exec(binding);
    if (!match) throw new Error('Привязка должна иметь вид bank:route:inn.');
    return { bank: match[1] as 'alfa' | 'tbank', route: match[2] as 'bank' | 'direct', inn: parseInn(match[3]) };
  });
  if (new Set(settings.map(setting => setting.bank)).size !== settings.length) {
    throw new Error('Один тестовый снимок может содержать только один маршрут для каждого банка.');
  }
  const encoded = process.env.LEGAL_ENTITIES_CREDENTIAL_KEY?.trim() ?? '';
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('Настройте ключ шифрования ЦУП.');
  }
  const repository = new LegalEntitiesRepository();
  try {
    const profiles = [];
    for (const { bank, route, inn } of settings) {
      const entity = await repository.get(inn);
      if (!entity) throw new Error('Юрлицо для тестового профиля отсутствует.');
      profiles.push(giftTestProfile(entity, bank, route, key));
    }
    await writeFile(target, JSON.stringify({ version: 1, profiles }), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify(profiles.map(({ bank, route, id, revision }) => ({ bank, route, id, revision }))));
  } finally {
    key.fill(0);
    await repository.onModuleDestroy();
  }
}

main().catch(() => {
  console.error('Экспорт тестовых профилей не выполнен. Проверьте конфигурацию и доступ к закрытому каталогу.');
  process.exitCode = 1;
});
