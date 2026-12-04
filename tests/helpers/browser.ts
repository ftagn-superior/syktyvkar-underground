import { chromium, type ConsoleMessage } from 'playwright';

/** Worlds without routes return 404 on this optional endpoint. Other HTTP failures must surface. */
export function missingFixtureBusNetwork(message: ConsoleMessage, origin: string) {
  return (
    message.location().url === origin + '/api/bus-network' &&
    message.text().includes('404 (Not Found)')
  );
}

/** Keep software rendering settings identical; native-focus checks need full Chromium. */
export function launchTestBrowser({
  renderer = 'software',
  channel,
  args = [],
  headless = true,
}: {
  renderer?: 'software' | 'default';
  channel?: 'chromium';
  args?: string[];
  headless?: boolean;
} = {}) {
  return chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    channel,
    headless,
    args: [
      ...(renderer === 'software'
        ? ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader']
        : []),
      ...args,
    ],
  });
}
