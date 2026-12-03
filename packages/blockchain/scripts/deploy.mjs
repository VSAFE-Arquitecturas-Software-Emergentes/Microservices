import {
  JsonRpcProvider,
  ContractFactory,
  Contract,
  Wallet,
  hexlify,
  randomBytes,
  parseEther,
} from 'ethers';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from 'dotenv';
const root = fileURLToPath(new URL('../../../', import.meta.url));
config({ path: path.join(root, '.env'), quiet: true });
const artifact = JSON.parse(
  await readFile(
    new URL('../artifacts/contracts/IncidentAudit.sol/IncidentAudit.json', import.meta.url),
    'utf8',
  ),
);
const rpc = process.env.BLOCKCHAIN_RPC_URL || 'http://127.0.0.1:8545';
const provider = new JsonRpcProvider(rpc);
const file = path.join(root, '.local', 'blockchain.json');
async function deploy() {
  try {
    const { chainId } = await provider.getNetwork();
    if (process.env.BLOCKCHAIN_CHAIN_ID && chainId !== BigInt(process.env.BLOCKCHAIN_CHAIN_ID)) {
      throw new Error('The configured chain ID differs from the node');
    }
    const demo =
      chainId === 31337n &&
      process.env.DATA_MODE === 'demo' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(rpc).hostname);
    const configuredKey = process.env.BLOCKCHAIN_PRIVATE_KEY;
    if (!demo && (!configuredKey || !process.env.BLOCKCHAIN_CHAIN_ID)) {
      throw new Error('Configure the writer key and expected chain ID for a remote deployment');
    }
    const previous = demo
      ? await readFile(file, 'utf8')
          .then(JSON.parse)
          .catch(() => null)
      : null;
    const generatedKey =
      demo && !configuredKey
        ? previous?.writerPrivateKey || Wallet.createRandom().privateKey
        : undefined;
    const signer = new Wallet(configuredKey || generatedKey, provider);
    if (
      demo &&
      previous?.rpc === rpc &&
      previous.address &&
      (await provider.getCode(previous.address)) !== '0x'
    ) {
      const existing = new Contract(previous.address, artifact.abi, provider);
      const matches = await Promise.all([existing.deploymentId(), existing.writer()])
        .then(
          ([instance, writer]) => instance === previous.deploymentId && writer === signer.address,
        )
        .catch(() => false);
      if (matches) {
        console.log('Contrato local listo:', previous.address);
        return;
      }
    }
    if (generatedKey && (await provider.getBalance(signer.address)) < parseEther('0.01')) {
      const funder = await provider.getSigner();
      await (await funder.sendTransaction({ to: signer.address, value: parseEther('1') })).wait();
    }
    const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(
      hexlify(randomBytes(32)),
    );
    await contract.waitForDeployment();
    const result = {
      address: await contract.getAddress(),
      rpc: demo ? rpc : undefined,
      chainId: String(chainId),
      deploymentId: await contract.deploymentId(),
      // This is a generated Hardhat-only key, never the configured remote writer.
      writerPrivateKey: generatedKey,
    };
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.${process.pid}.partial`, JSON.stringify(result, null, 2), {
      mode: 0o600,
    });
    await rename(`${file}.${process.pid}.partial`, file);
    console.log('Contrato de auditoría desplegado:', result.address);
  } finally {
    provider.destroy();
  }
}
await deploy();
