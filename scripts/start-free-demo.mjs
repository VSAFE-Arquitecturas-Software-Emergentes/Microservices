import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { background, npmRun, pause, root, waitFor } from './lib.mjs';

const web = 'http://127.0.0.1:5173';
const chain = 'http://127.0.0.1:8545';
const services = [
  ['ROUTE_PLANNING', 3101],
  ['RISK_ASSESSMENT', 3102],
  ['INCIDENT_REPORTING', 3103],
  ['JOURNEY_ALERTS', 3104],
];
assert.equal(process.env.DATA_MODE, 'demo', 'Configura DATA_MODE=demo en el entorno local');
assert(
  !process.env.DATABASE_URL && !process.env.PORT,
  'La demo usa la conexión y el puerto propios de cada servicio',
);
assert(
  !process.env.BLOCKCHAIN_PRIVATE_KEY && !process.env.BLOCKCHAIN_CONTRACT_ADDRESS,
  'La demo usa el contrato y la cuenta locales generados por chain:deploy',
);
assert((process.env.BLOCKCHAIN_RPC_URL || chain) === chain, 'La demo requiere Hardhat local');
assert(
  !process.env.BLOCKCHAIN_CHAIN_ID || process.env.BLOCKCHAIN_CHAIN_ID === '31337',
  'La demo requiere la red local 31337',
);
for (const [service, port] of services) {
  const url = process.env[`${service}_DATABASE_URL`];
  assert(
    URL.canParse(url),
    `Falta la conexión local de ${service}. Ejecuta npm run setup al instalar.`,
  );
  const db = new URL(url);
  assert(
    db.protocol === 'postgresql:' &&
      db.hostname === '127.0.0.1' &&
      db.port === '55436' &&
      db.pathname === `/${service.toLowerCase()}_db`,
    `Base local incorrecta para ${service}`,
  );
  assert(
    process.env[`${service}_URL`] === `http://127.0.0.1:${port}`,
    `Servicio local incorrecto para ${service}`,
  );
}
const brokerUrl = process.env.AMQP_URL;
assert(URL.canParse(brokerUrl), 'Falta la conexión local de RabbitMQ');
const broker = new URL(brokerUrl);
assert(
  broker.protocol === 'amqp:' &&
    broker.hostname === '127.0.0.1' &&
    broker.port === '5676' &&
    broker.pathname === '/vsafe',
  'La demo requiere RabbitMQ local',
);

const frontend = path.resolve(root, '../WebApp');
const vite = path.join(frontend, 'node_modules/vite/bin/vite.js');
await access(vite).catch(() => {
  throw new Error('Instala las dependencias de WebApp con npm ci --prefix ../WebApp');
});
const network = await fetch(chain, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  signal: AbortSignal.timeout(3000),
}).catch(() => {
  throw new Error('Arranca la infraestructura local indicada en la guía de la demo');
});
assert.equal((await network.json()).result, '0x7a69', 'Se esperaba la red Hardhat 31337');
process.env.BLOCKCHAIN_CHAIN_ID = '31337';
process.env.ASSISTANT_ENABLED = 'true';
process.env.ASSISTANT_AUTO_PREPARE = 'true';
await npmRun('run', 'build');
await npmRun('run', 'db:migrate');
await npmRun('run', 'chain:deploy');
await npmRun('run', 'preview:local');

try {
  await waitFor(`${web}/explore`, 1200);
} catch {
  await background(
    'web-demo',
    process.execPath,
    [vite, '--host', '127.0.0.1', '--port', '5173', '--strictPort'],
    process.env,
    frontend,
  );
  await waitFor(`${web}/explore`);
}
const session = await fetch(`${web}/api/v1/sessions`, { signal: AbortSignal.timeout(3000) });
assert(
  session.ok && (await session.json()).demo === true,
  'La WebApp debe apuntar al Gateway de demo',
);
const cookie = session.headers.get('set-cookie')?.split(';')[0];
assert(cookie, 'El Gateway de demo no abrió la sesión');
const model = await waitForModels(cookie);
console.log(`Demo lista · ONNX ${model.version} · Qwen3 local · Hardhat 31337\n${web}/explore`);

async function waitForModels(cookie) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${web}/api/v1/routes/model`, {
      headers: { cookie },
      signal: AbortSignal.timeout(3000),
    });
    assert(response.ok, 'No se pudo consultar la ficha ONNX desde la WebApp');
    const model = await response.json();
    assert(model.available, 'El modelo municipal ONNX no está disponible');
    if (model.assistant?.state === 'READY') return model;
    assert(
      !['DISABLED', 'UNAVAILABLE'].includes(model.assistant?.state),
      'Qwen3 no está listo. Revisa .local/logs/risk-assessment.log y reinicia Risk Assessment con el modelo preparado.',
    );
    await pause(1000);
  }
  throw new Error(
    'Qwen3 continúa preparándose. Espera la descarga inicial y vuelve a ejecutar la demo.',
  );
}
