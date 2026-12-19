// Records a REAL Badgr Local dashboard flow with Playwright, then crops/captions it with FFmpeg. No mocks: it needs a running
// `badgr-local serve <model>` gateway. Usage: node scripts/record-demo.mjs <out-dir> <base-url> <model> "<prompt>" "<caption>"
// It writes vertical.mp4, horizontal.mp4, thumbnail.png and evidence.json (the real answer, timing and the gateway's own evidence).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const [out, base, model, prompt, caption] = process.argv.slice(2);
if (!caption) { console.error('usage: record-demo.mjs <out-dir> <base-url> <model> <prompt> <caption>'); process.exit(2); }
fs.mkdirSync(out, { recursive: true });
const raw = path.join(out, '.raw'); fs.rmSync(raw, { recursive: true, force: true });
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: raw, size: { width: 1280, height: 720 } } });
const page = await ctx.newPage();
const evidence = { demo: path.basename(out), model, status: 'failed', startedAt: new Date().toISOString() };
try {
  await page.goto(base);
  await page.getByText('Ready for local inference').waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'Open the Playground' }).click();
  const box = page.getByLabel('Message');
  await box.waitFor({ timeout: 15000 });
  await box.pressSequentially(prompt, { delay: 35 });
  await page.waitForTimeout(600);
  const t0 = Date.now();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('pre', { hasText: /\S/ }).nth(1).waitFor({ timeout: 240000 }).catch(() => {});
  await page.waitForFunction(() => !document.body.innerText.includes('Working on your computer'), null, { timeout: 240000 });
  evidence.wallMs = Date.now() - t0;
  await page.waitForTimeout(2500);
  evidence.answer = (await page.locator('pre').last().innerText()).slice(0, 1200);
  evidence.visibleMeta = (await page.locator('.card p.muted').allInnerTexts()).filter((t) => /Local/.test(t)).slice(-1)[0] ?? null;
  await page.screenshot({ path: path.join(out, 'screenshot.png') });
  evidence.status = evidence.answer && !/^\(empty reply\)/.test(evidence.answer) ? 'passed' : 'failed';
} catch (e) { evidence.error = String(e.message).slice(0, 300); await page.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {}); }
await ctx.close(); await browser.close();
const webm = fs.readdirSync(raw).find((f) => f.endsWith('.webm'));
if (evidence.status === 'passed' && webm) {
  const src = path.join(raw, webm); const text = caption.replace(/[\\:'%]/g, ' ');
  const ff = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
  const font = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'].find((f) => fs.existsSync(f));
  const draw = (y, size) => (font ? `,drawtext=fontfile=${font}:text='${text}':fontcolor=white:fontsize=${size}:box=1:boxcolor=black@0.6:boxborderw=14:x=(w-text_w)/2:y=${y}` : '');
  ff(['-i', src, '-vf', `scale=1920:1080:flags=lanczos${draw(60, 44)}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(out, 'horizontal.mp4')]);
  ff(['-i', src, '-vf', `scale=-2:1080,crop=608:1080:in_w/2-304:0,scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black${draw(120, 50)}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(out, 'vertical.mp4')]);
  ff(['-i', path.join(out, 'screenshot.png'), '-vf', 'scale=1280:720', path.join(out, 'thumbnail.png')]);
  fs.writeFileSync(path.join(out, 'caption.txt'), `${caption}\n\nReal local inference on ${model}. Same dashboard, real result.\naibadgr.com\n`);
}
fs.rmSync(raw, { recursive: true, force: true });
fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
console.log(evidence.status, evidence.wallMs ?? '', evidence.error ?? '');
process.exit(evidence.status === 'passed' ? 0 : 1);
