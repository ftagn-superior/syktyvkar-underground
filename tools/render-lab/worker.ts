import { open } from './runtime';
let driver: Awaited<ReturnType<typeof open>>;
let canvas: OffscreenCanvas;
self.onmessage = async ({ data }) => {
  try {
    if (data.canvas) {
      canvas = data.canvas;
      driver = await open(canvas, 'C', data.measure);
      const { renderer, mapVersion, timer } = driver;
      self.postMessage({ renderer, mapVersion, timer });
    } else if (data.capture) {
      self.postMessage(await canvas.convertToBlob());
    } else {
      self.postMessage(await driver.step(data.route, data.index, data.fade));
    }
  } catch (e) {
    self.postMessage({ error: String(e) });
  }
};
