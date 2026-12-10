const fs = require('fs');
const NL = String.fromCharCode(10);
function resolve(file, chooser) {
  const lines = fs.readFileSync(file, 'utf8').split(NL);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].startsWith('<<<<<<< ')) {
      const head = [], theirs = [];
      let side = 'h';
      i++;
      while (i < lines.length && !lines[i].startsWith('>>>>>>> ')) {
        if (lines[i].startsWith('=======')) { side = 't'; i++; continue; }
        (side === 'h' ? head : theirs).push(lines[i]);
        i++;
      }
      i++;
      out.push(...chooser(head, theirs));
    } else { out.push(lines[i]); i++; }
  }
  fs.writeFileSync(file, out.join(NL));
}
let idx = 0;
resolve('src/auth/auth.service.ts', (h) => h);
resolve('src/integrations/viva/viva-admin.service.ts', (h, t) => (++idx === 3 ? t : h));
resolve('scripts/lib/cup-media-recovery-closure.mjs', (h) => h);
resolve('test/admin-ui-auth-isolation.test.ts', (h) => h);
resolve('src/support/support-persistence.service.ts', (h, t) => t);
console.log('mechanical done');
