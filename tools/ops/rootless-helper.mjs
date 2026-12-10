import { preflight } from './preflight.mjs';
import { snapshot } from './snapshot.mjs';

// This helper runs in the separately pinned Node image, with no network.
const [operation, ...args] = process.argv.slice(2);
try {
  if (operation === 'preflight' && args.length === 3) {
    console.log(JSON.stringify(await preflight({ image: args[0], registry: args[1], environment: args[2], contractFile: '/secrets/deploy-contract.json', contentDir: '/content', secretFile: '/secrets/bot.env' })));
  } else if (operation === 'snapshot' && args.length === 0) {
    await snapshot({ source: '/state', destination: '/tmp/snapshot' });
  } else throw Error('invalid helper operation');
} catch (error) { console.error(`helper failed: ${error.message}`); process.exitCode = 1; }
