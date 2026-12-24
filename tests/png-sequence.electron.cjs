'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {PNG} = require('../windows/node_modules/pngjs');

const root = path.resolve(__dirname, '..');
const { _electron } = require(process.env.FRAME_PLAYWRIGHT_MODULE || 'playwright-core');
const [electron, nativeApp] = process.argv.slice(2);
const width = 65, height = 49, fps = 12;
const colors = [[225,30,38], [30,222,45], [40,45,224], [225,30,38]];

function fixture(rgb, w = width, h = height) {
  const png = new PNG({width:w, height:h});
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      png.data.set([...rgb, x < 12 ? 0 : x < 28 ? 128 : 255], i);
    }
  }
  return PNG.sync.write(png);
}

function checkFrame(file, index, lossless) {
  const png = PNG.sync.read(file);
  assert.deepEqual([png.width, png.height], [width, height]);
  const alpha = x => png.data[(20 * width + x) * 4 + 3];
  const rgb = [...png.data.subarray((20 * width + 40) * 4, (20 * width + 40) * 4 + 3)];
  assert.ok(alpha(4) < 20 && Math.abs(alpha(20) - 128) < 28 && alpha(40) > 235,
    `Lost transparency on frame ${index}: ${[alpha(4), alpha(20), alpha(40)]}`);
  if (lossless) {
    assert.deepEqual(rgb, colors[index]);
    assert.deepEqual([alpha(4), alpha(20), alpha(40)], [0,128,255]);
  } else {
    assert.ok(rgb.every((c,i) => Math.abs(c - colors[index][i]) < 55),
      `Unexpected frame ${index} color: ${rgb}`);
  }
}

async function main() {
  assert.ok(electron, 'Pass the macOS Electron executable and optionally the native Frame executable.');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'frame-sequence-test-'));
  const sequence = path.join(temp, '测试序列'), state = path.join(temp, 'state'), out = path.join(temp, 'out');
  const native = path.join(temp, 'native');
  for (const directory of [sequence, state, out, native]) await fs.mkdir(directory);
  const files = ['frame1.png', 'frame2.PNG', 'frame10.png', 'frame11.png'].map(name => path.join(sequence, name));
  await Promise.all(files.map((file,i) => fs.writeFile(file, fixture(colors[i]))));
  await fs.writeFile(path.join(sequence, 'ignored.txt'), 'ignored');
  await fs.writeFile(path.join(sequence, '.hidden.png'), fixture(colors[0]));
  await fs.writeFile(path.join(state, 'settings.json'), JSON.stringify({outputDir: out}));

  if (nativeApp) {
    for (const ext of ['svga','pag']) {
      const result = spawnSync(nativeApp, ['--smoke-test', sequence, '--tool', 'png-'+ext,
        '--sequence-fps', String(fps), '--output', native], {encoding:'utf8', timeout:90000});
      assert.equal(result.status, 0, result.stdout + result.stderr + (result.error || ''));
      assert.match(result.stdout, /SMOKE PASSED/);
    }
  }

  const app = await _electron.launch({
    executablePath: electron,
    args: [path.join(root, 'windows/app'), '--test-state', state],
    env: {...process.env, FRAME_TEST_FFMPEG: process.env.FRAME_TEST_FFMPEG || 'ffmpeg',
      FRAME_TEST_FFPROBE: process.env.FRAME_TEST_FFPROBE || 'ffprobe'}
  });
  try {
    const page = await app.firstWindow(), errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await page.waitForSelector('#add-files');
    const setting = page.locator('#sequence-fps');
    const switchTool = async tool => {
      await page.locator(`[data-tool="${tool}"]`).click();
      await page.waitForFunction(t => window.document.querySelector('.active-tool')?.dataset.tool === t, tool);
    };
    const add = paths => page.evaluate(paths => post('addPaths', {paths}), paths);
    const run = async (previous = '') => {
      await page.locator('#convert').click();
      await page.waitForFunction(old => !state.busy &&
        (current()?.status === 'error' || (current()?.status === 'done' && current()?.output !== old)),
      previous, {timeout:90000});
      const result = await page.evaluate(() => ({...current()}));
      assert.equal(result.status, 'done', result.error);
      return result;
    };
    const generated = [];
    for (const ext of ['svga','pag']) {
      const tool = 'png-' + ext;
      await switchTool(tool);
      assert.equal(await page.locator('#sequence-folder').isVisible(), true);
      assert.equal(await page.locator('#output-quality-control').isVisible(), ext === 'pag');
      await add(ext === 'svga' ? [files[2], files[1], files[3], files[0]] : [sequence]);
      await page.locator('#stage img').waitFor();
      assert.equal(await page.locator('#canvas-tag').innerText(), '首帧 · 4 帧');
      await setting.fill(String(fps));
      await setting.press('Tab');
      await page.waitForFunction(fps => state.settings.sequenceFPS === fps, fps);
      const first = await run();
      assert.equal(first.resultFrames, 4);
      assert.equal(path.extname(first.output), '.' + ext);
      generated.push({file:first.output, ext});
      if (nativeApp) generated.push({file:path.join(native, '测试序列.' + ext), ext});
      if (ext === 'svga') {
        await setting.fill('30');
        await setting.press('Tab');
        await page.locator('.settings-changed').waitFor();
        const second = await run(first.output);
        assert.notEqual(second.output, first.output);
        assert.ok((await fs.stat(first.output)).size > 0);
      }
    }

    for (const {file,ext} of generated) {
      await switchTool(ext + '-png');
      await add([file]);
      await page.waitForFunction(() => ['ready','error'].includes(current()?.status), null, {timeout:60000});
      const input = await page.evaluate(() => ({...current()}));
      assert.equal(input.status, 'ready', input.error);
      assert.equal(input.info.fps, fps);
      assert.ok(Math.abs(input.info.duration - colors.length/fps) < 0.001);
      const result = await run();
      const names = (await fs.readdir(result.output)).sort();
      assert.equal(names.length, colors.length);
      for (const [i, name] of names.entries()) {
        checkFrame(await fs.readFile(path.join(result.output, name)), i, ext === 'svga');
      }
    }

    const bad = path.join(temp, 'wrong-size.png');
    await fs.writeFile(bad, fixture(colors[0], 32, 32));
    await switchTool('png-svga');
    await add([files[0], bad]);
    await page.waitForFunction(() => current()?.status === 'error');
    assert.match(await page.evaluate(() => current().error), /尺寸必须一致/);
    assert.deepEqual(errors, []);
    console.log('PASS: numeric order, PNG multi-select and folders, frame rate, alpha, malformed sequence rejection and non-destructive re-export.');
    console.log('Decoded outputs from: ' + generated.map(item => item.file).join(', '));
  } finally {
    await app.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
