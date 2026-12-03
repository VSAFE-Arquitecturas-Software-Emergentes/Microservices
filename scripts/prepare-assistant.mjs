import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { root } from './lib.mjs';
const model = 'onnx-community/Qwen3-0.6B-ONNX-OPT';
const revision = '4799e655597b49210adb5c1ebe5b9d3bd04005a0';
const dir =
  process.env.ASSISTANT_MODEL_DIR ||
  (process.env.RAILWAY_VOLUME_MOUNT_PATH
    ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'vsafe-assistant', 'qwen3-0.6b')
    : path.join(root, '.local/models/qwen3-0.6b'));
const files = [
  'config.json',
  'generation_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model_q4.onnx',
  'onnx/model_q4.onnx_data',
];
const expected = {
  'config.json': '86c544072c56874ad015eb70647bba4a2df163f66968dfced8ea0ca387fcae16',
  'generation_config.json': '7dfbda99ac3e2efae82d814cedf73f4a5f63eb46298d486b4ff779bab7ee496d',
  'tokenizer.json': '40ae5d1ee027b985684a3bbeef4ee16b2b5697d1d90658bec5bc5d2a73018bd7',
  'tokenizer_config.json': '04984a9d62f1a94b929fca5670c1ab4f66aa330877816038fa88a41a158bd4b6',
  'onnx/model_q4.onnx': 'be5f0d8d03ac387bdd2d2582e4e114ca3c23a44b70bf03be609844542107745c',
  'onnx/model_q4.onnx_data': '22f7763f31c1be426affc5b14cc37aa9c1c48e29d8ff043551a20606bd105e0f',
};
async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
for (const file of files) {
  const dest = path.join(dir, file);
  const availableHash = await sha256(dest).catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (availableHash !== expected[file]) {
    console.log(`Downloading ${file}`);
    const res = await fetch(`https://huggingface.co/${model}/resolve/${revision}/${file}`, {
      signal: AbortSignal.timeout(300000),
    });
    if (!res.ok || !res.body) throw new Error(`Download failed: ${res.status}`);
    await mkdir(path.dirname(dest), { recursive: true });
    const temporary = `${dest}.${randomUUID()}.partial`;
    try {
      await pipeline(Readable.fromWeb(res.body), createWriteStream(temporary, { flags: 'wx' }));
      if ((await sha256(temporary)) !== expected[file]) throw new Error(`Checksum failed: ${file}`);
      await rename(temporary, dest);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
await writeFile(
  path.join(dir, 'vsafe-source.json'),
  JSON.stringify({ model, revision, license: 'Apache-2.0', hashes: expected }, null, 2),
);
console.log('Local ONNX assistant ready. No inference API key required.');
