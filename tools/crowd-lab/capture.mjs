import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { inChrome, warm } from './browser.mjs';

const screens = new URL('./screens/', import.meta.url);
const results = new URL('./results/', import.meta.url);
await Promise.all([screens, results].map((directory) => mkdir(directory, { recursive: true })));

await inChrome(async (page, { renderer, chrome }) => {
  const shot = (name) =>
    page.screenshot({ path: fileURLToPath(new URL(name + '.jpg', screens)), quality: 92 });
  async function arrange(view, count, night = false, winter = false) {
    await page.evaluate(
      ({ view, count, night, winter }) => {
        const lab = window.lab;
        lab.setMode(0);
        lab.frame(0);
        lab.setView(view);
        lab.lighting(night);
        lab.season(winter);
        lab.setMode(count);
      },
      { view, count, night, winter },
    );
    await warm(page, 3);
  }

  // Inspect actual instanced submissions, outside all timing runs.
  async function inspect() {
    return page.evaluate(() => {
      const gl = document.querySelector('canvas').getContext('webgl2');
      const original = gl.drawElementsInstanced;
      const calls = [];
      gl.drawElementsInstanced = function (...args) {
        calls.push({
          pass: this.getParameter(this.FRAMEBUFFER_BINDING) ? 'shadow' : 'main',
          triangles: args[1] / 3,
          instances: args[4],
        });
        return original.apply(this, args);
      };
      try {
        window.lab.frame(0);
        return { ...window.lab.stats(), calls };
      } finally {
        gl.drawElementsInstanced = original;
      }
    });
  }

  const checks = { chrome, renderer };
  for (const [name, view, count, night, winter] of [
    ['day', 'street', 40],
    ['night', 'street', 40, true],
    ['close', 'close', 40],
    ['above', 'above', 100],
    ['winter', 'close', 40, false, true],
    ['forty', 'group', 40],
    ['30m', 'distant', 40],
  ]) {
    await arrange(view, count, night, winter);
    const check = (checks[name] = await inspect());
    assert.ok(check.visible > 0);
    assert.ok(check.calls.filter((c) => c.pass === 'main').length <= 4);
    assert.ok(check.calls.filter((c) => c.pass === 'shadow').length <= 2);
    assert.ok(!check.calls.some((c) => c.pass === 'shadow' && c.triangles <= 150));
    if (view === 'group') assert.equal(check.visible, 40);
    await shot(name);
  }
  assert.equal(checks['30m'].near, 0);
  assert.deepEqual(checks['30m'].calls, [{ pass: 'main', triangles: 150, instances: 40 }]);

  // A submitted far mesh could still be fully discarded by the fragment shader.
  checks.farPixels = await page.evaluate(() => {
    const gl = document.querySelector('canvas').getContext('webgl2');
    function read(count) {
      window.lab.setMode(count);
      window.lab.frame(0);
      const rgba = new Uint8Array(4 * gl.drawingBufferWidth * gl.drawingBufferHeight);
      gl.readPixels(
        0,
        0,
        gl.drawingBufferWidth,
        gl.drawingBufferHeight,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        rgba,
      );
      return rgba;
    }
    const a = read(40),
      b = read(0);
    let pixels = 0;
    for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 15) pixels++;
    return pixels;
  });
  assert.ok(checks.farPixels > 10000);
  checks.empty = await inspect();
  assert.equal(checks.empty.calls.length, 0);

  await arrange('street', 1000);
  checks.full = await inspect();
  assert.ok(checks.full.visible < 1000);
  assert.deepEqual(checks.full.calls.map((c) => c.pass).sort(), ['main', 'main', 'shadow']);
  await shot('thousand');
  await arrange('transition', 1);
  await page.evaluate(() => window.lab.frame(0.999));
  for (const ms of [0, 30, 60, 90, 120, 150]) {
    await page.evaluate((ms) => window.lab.frame(1 + ms / 1000), ms);
    await shot('phone-' + String(ms).padStart(3, '0') + 'ms');
  }
  // Move one uninterrupted camera through both LOD boundaries.
  for (const distance of [17, 19, 21, 23, 26]) {
    await page.evaluate((d) => {
      const lab = window.lab,
        camera = lab.scene.activeCamera;
      camera.position.z = 3 + d;
      camera.rotation.x = 0.025;
      camera.rotation.y = 0;
      camera.fov = 0.27;
      lab.frame(1.25);
    }, distance);
    await shot('lod-' + distance + 'm');
  }
  await arrange('street', 50);
  await page.evaluate(() => window.lab.loadAvatars());
  await warm(page, 4);
  await shot('avatars');

  await writeFile(new URL('render.json', results), JSON.stringify(checks, null, 2) + '\n');
  console.log('Far pixels', checks.farPixels, '1000 pedestrians', checks.full);
});

// Exercise the interactive entry point with its own browser and animation loop.
await inChrome(async (page) => {
  page.setDefaultTimeout(90000);
  await page.waitForFunction(() => window.lab?.scene.isReady() && window.lab.stats().visible > 0);
  await page.getByRole('button', { name: 'Пауза' }).click();
  await page.screenshot({ path: fileURLToPath(new URL('controls.jpg', screens)), quality: 92 });
  for (const name of ['Ночь', 'Зима', 'Сверху']) {
    const button = page.getByRole('button', { name });
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
  }
  const slider = page.getByRole('slider');
  await slider.press('Home');
  await page.waitForFunction(() => window.lab.stats().visible === 0);
  await slider.press('End');
  await page.waitForFunction(() => window.lab.stats().visible > 0);
  assert.equal(await slider.inputValue(), '1000');
}, '');
