import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const rootDir = process.cwd();
const sourceDir = join(rootDir, 'client-sdk');
const distDir = join(rootDir, 'dist');
const distClientSdkDir = join(distDir, 'client-sdk');
const sourceBrandingDir = join(sourceDir, 'branding');
const distBrandingDir = join(distClientSdkDir, 'branding');

if (!existsSync(sourceDir)) {
  console.error(`Source directory not found: ${sourceDir}`);
  process.exit(1);
}

mkdirSync(distClientSdkDir, { recursive: true });

const files = [
  'admin-panel-message.wav',
  'phab-admin-panel.js',
  'phab-pilot-finance.js',
  ...['phab-pilot-desk.js', 'phab-pilot-reports.js'].filter(file => existsSync(join(sourceDir, file))),
  ...(existsSync(join(sourceDir, 'phab-pilot-catalog.js')) ? ['phab-pilot-catalog.js'] : []),
  'phab-customers.js',
  'phab-scheduling-admin.js',
  'phab-community-results-templates.js',
  'phab-gift-certificates-admin.js',
  'phab-referral-links-admin.js',
  'phab-residency-check.js',
  'phab-residency-check.css',
  'phab-qr-links-admin.js',
  'phab-training-restrictions-admin.js',
  'phab-piter-broadcast-admin.js',
  'phab-community-feed.js',
  'phab-communities-showcase.js',
  'phab-client-messenger.js',
  'phab-tournaments-showcase.js',
  'phab-messenger-push-sw.js'
];
for (const file of files) {
  const sourceFile = join(sourceDir, file);
  cpSync(sourceFile, join(distDir, file));
  cpSync(sourceFile, join(distClientSdkDir, file));
}

if (existsSync(sourceBrandingDir)) {
  mkdirSync(distBrandingDir, { recursive: true });
  cpSync(sourceBrandingDir, distBrandingDir, { recursive: true });
}

// The supplied font binaries remain build inputs, not arbitrary runtime binaries.
// Ship one self-contained, locally rendered asset pack, with no Claude/CDN calls.
const templatesDir = join(rootDir, 'assets', 'community-results-templates');
const assets = { version: 'vnd-results-figma-v3', html: {}, resources: {} };
const divisions = ['ultranovice', 'start', 'rokot', 'smash'];
const templateNames = divisions.map(division => `figma_${division}.html`);
const htmlDir = join(templatesDir, 'html');
if (readdirSync(htmlDir).some(name => !templateNames.includes(name))) {
  throw new Error('Unexpected community results template');
}
for (const name of templateNames) {
  const html = readFileSync(join(htmlDir, name), 'utf8');
  if (/<script|\son\w+=|https?:\/\//i.test(html)) throw new Error('Template must be static and local: ' + name);
  assets.html[name.replace('.html', '')] = html;
}
const mimeTypes = {'.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.svg': 'image/svg+xml'};
for (const directory of ['fonts', 'img']) {
  for (const name of readdirSync(join(templatesDir, directory)).sort()) {
    const mime = mimeTypes[name.slice(name.lastIndexOf('.'))];
    if (!mime || (directory === 'img') !== name.endsWith('.svg')) throw new Error('Unexpected community results asset: ' + name);
    assets.resources[directory + '/' + name] = 'data:' + mime + ';base64,' + readFileSync(join(templatesDir, directory, name)).toString('base64');
  }
}
writeFileSync(join(distClientSdkDir, 'community-results-assets.json'), JSON.stringify(assets));

console.log('Client SDK and community results templates copied to dist/');
