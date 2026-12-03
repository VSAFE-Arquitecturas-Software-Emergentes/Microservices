import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { JsonRpcProvider, Wallet, Contract, Transaction } from 'ethers';
import pg from 'pg';
import { format } from 'prettier';
import { root } from './lib.mjs';
import { integrationSql } from '../packages/platform/dist/database.js';
import { BlockchainAudit } from '../services/incident-reporting/dist/infrastructure/blockchain-audit.js';
import { PgReports } from '../services/incident-reporting/dist/infrastructure/pg-reports.js';

const connectionString = process.env.INCIDENT_REPORTING_DATABASE_URL;
const rpc = process.env.BLOCKCHAIN_RPC_URL || 'http://127.0.0.1:8545';
const location = new URL(connectionString);
if (
  process.env.DATA_MODE !== 'demo' ||
  location.hostname !== '127.0.0.1' ||
  location.port !== '55436' ||
  location.pathname !== '/incident_reporting_db' ||
  rpc !== 'http://127.0.0.1:8545' ||
  process.env.BLOCKCHAIN_PRIVATE_KEY
) {
  throw new Error('Recovery test is restricted to the VSafe isolated local PostgreSQL and Hardhat');
}
const provider = new JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 });
const schema = `audit_recovery_${randomUUID().replaceAll('-', '')}`;
const dbOptions = { connectionString, options: `-c search_path=${schema},public` };
if (process.argv[2] === '--tick') {
  if (!/^audit_recovery_[a-f0-9]{32}$/.test(process.env.VSAFE_AUDIT_TEST_SCHEMA || '')) {
    throw new Error('Expected an isolated recovery fixture schema');
  }
  dbOptions.options = `-c search_path=${process.env.VSAFE_AUDIT_TEST_SCHEMA},public`;
  const pool = new pg.Pool(dbOptions);
  await new BlockchainAudit(pool).tick();
  await pool.end();
  provider.destroy();
} else {
  assert.equal((await provider.getNetwork()).chainId, 31337n);
  const local = JSON.parse(await readFile(path.join(root, '.local', 'blockchain.json'), 'utf8'));
  assert.equal(local.rpc, rpc);
  const writer = new Wallet(local.writerPrivateKey);
  const contract = new Contract(
    local.address,
    ['function writer() view returns(address)'],
    provider,
  );
  assert.equal(await contract.writer(), writer.address);
  const admin = new pg.Client({ connectionString });
  await admin.connect();
  const pool = new pg.Pool(dbOptions);
  let schemaCreated = false;
  let automineDisabled = false;
  const exec = promisify(execFile);
  const worker = async () =>
    exec(process.execPath, [process.argv[1], '--tick'], {
      cwd: root,
      env: { ...process.env, VSAFE_AUDIT_TEST_SCHEMA: schema },
      timeout: 15000,
    });
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    for (const file of ['001_initial.sql', '002_audit_submission.sql']) {
      await pool.query(
        await readFile(path.join(root, 'services/incident-reporting/migrations', file), 'utf8'),
      );
    }
    await pool.query(integrationSql);
    const owner = 'recovery-fixture';
    const incident = await new PgReports(pool).create(
      owner,
      {
        location: { lat: -12.154, lng: -76.987 },
        observedAt: new Date().toISOString(),
        category: 'OBSTRUCTION',
        description: 'Isolated audit recovery test',
      },
      randomUUID(),
    );
    const version = () =>
      pool
        .query(
          'SELECT pending_tx_hash,pending_signed_tx,tx_hash,attempts FROM audit_records WHERE incident_id=$1',
          [incident.id],
        )
        .then((r) => r.rows[0]);
    const nonce = await provider.getTransactionCount(writer.address, 'latest');
    await provider.send('evm_setAutomine', [false]);
    automineDisabled = true;
    await worker();
    const pending = await version();
    assert.match(pending.pending_tx_hash, /^0x[a-f0-9]{64}$/);
    assert.equal(Transaction.from(pending.pending_signed_tx).hash, pending.pending_tx_hash);
    assert.equal(pending.tx_hash, null);
    assert.equal(await provider.getTransactionReceipt(pending.pending_tx_hash), null);
    const checking = await new BlockchainAudit(pool).verify(owner, incident.id);
    assert.equal(checking.versions[0].status, 'PENDING');
    assert.equal(checking.versions[0].pendingTransactionHash, pending.pending_tx_hash);
    assert.ok(!JSON.stringify(checking).includes(pending.pending_signed_tx));
    // The first process has exited. Drop the mempool entry to exercise replay of the saved signature.
    assert.equal(await provider.send('hardhat_dropTransaction', [pending.pending_tx_hash]), true);
    assert.equal(await provider.getTransaction(pending.pending_tx_hash), null);
    await worker();
    assert.equal((await version()).pending_tx_hash, pending.pending_tx_hash);
    assert.equal((await provider.getTransaction(pending.pending_tx_hash)).nonce, nonce);
    await provider.send('evm_mine', []);
    await worker();
    const finished = await version();
    assert.equal(finished.tx_hash, pending.pending_tx_hash);
    assert.equal(finished.pending_signed_tx, null);
    assert.equal(await provider.getTransactionCount(writer.address, 'latest'), nonce + 1);
    const result = await new BlockchainAudit(pool).verify(owner, incident.id);
    assert.equal(result.versions[0].status, 'VERIFIED');
    const receipt = await provider.getTransactionReceipt(finished.tx_hash);
    assert.equal(receipt.status, 1);
    const evidence = {
      checkedAt: new Date().toISOString(),
      chainId: 31337,
      contract: local.address,
      initialStatus: checking.versions[0].status,
      transactionHash: finished.tx_hash,
      block: receipt.blockNumber,
      workerProcesses: 3,
      replayedFromDatabaseAfterMempoolDrop: true,
      minedTransactionsForWriter: 1,
      finalStatus: result.versions[0].status,
    };
    await mkdir(path.join(root, 'docs', 'validation'), { recursive: true });
    await writeFile(
      path.join(root, 'docs', 'validation', 'audit-recovery.json'),
      await format(JSON.stringify(evidence, null, 2), { parser: 'json', printWidth: 100 }),
    );
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    if (automineDisabled) await provider.send('evm_setAutomine', [true]);
    await pool.end();
    if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
    provider.destroy();
  }
}
