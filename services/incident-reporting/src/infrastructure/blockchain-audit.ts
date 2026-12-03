import { readFile } from 'node:fs/promises';
import { Pool, PoolClient } from 'pg';
import { JsonRpcProvider, Contract, FetchRequest, Transaction, Wallet, getAddress } from 'ethers';
import { workspacePath } from '@vsafe/platform';
import { Problem } from '@vsafe/contracts';
import { AuditPort } from '../application/report-service';
import { commitment, columns, incident } from './pg-reports';
const abi = [
  'function deploymentId() view returns(bytes32)',
  'function writer() view returns(address)',
  'function commitments(bytes32) view returns(bytes32)',
  'function anchor(bytes32,bytes32)',
];
// Serialize use of the contract writer's nonce across overlapping service instances.
const WRITER_LOCK = 31770221;
interface LocalChain {
  address?: string;
  rpc?: string;
  writerPrivateKey?: string;
}
interface AuditRecord {
  id: string;
  version: number;
  reference: string;
  commitment: string;
  pending_tx_hash: string | null;
  pending_signed_tx: string | null;
  pending_chain_instance: string | null;
  pending_at: Date | null;
  retry_at: Date;
}
interface Chain {
  provider: JsonRpcProvider;
  contract: Contract;
  address: string;
  id: bigint;
  instance: string;
  wallet?: Wallet;
}
export class BlockchainAudit implements AuditPort {
  private busy = false;
  private timer?: NodeJS.Timeout;
  constructor(private readonly pool: Pool) {}
  private async connect(write = false): Promise<Chain> {
    let local: LocalChain = {};
    try {
      local = JSON.parse(await readFile(workspacePath('.local', 'blockchain.json'), 'utf8'));
    } catch {}
    const configuredAddress = process.env.BLOCKCHAIN_CONTRACT_ADDRESS || local.address;
    if (!configuredAddress) throw new Error('CHAIN_NOT_CONFIGURED');
    const address = getAddress(configuredAddress);
    const rpc = process.env.BLOCKCHAIN_RPC_URL || local.rpc || 'http://127.0.0.1:8545';
    const request = new FetchRequest(rpc);
    request.timeout = 4500;
    const provider = new JsonRpcProvider(request);
    try {
      const { chainId: id } = await provider.getNetwork();
      if (process.env.BLOCKCHAIN_CHAIN_ID && id !== BigInt(process.env.BLOCKCHAIN_CHAIN_ID)) {
        throw new Error('CHAIN_ID_MISMATCH');
      }
      const contract = new Contract(address, abi, provider);
      const instance: string = await contract.deploymentId();
      if (!write) return { provider, contract, address, id, instance };

      const localDemo =
        id === 31337n &&
        process.env.DATA_MODE === 'demo' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(rpc).hostname);
      const key =
        process.env.BLOCKCHAIN_PRIVATE_KEY ||
        (localDemo && local.address?.toLowerCase() === address.toLowerCase()
          ? local.writerPrivateKey
          : undefined);
      if (!key) throw new Error('CHAIN_WRITER_KEY_REQUIRED');
      if (!localDemo && !process.env.BLOCKCHAIN_CHAIN_ID) {
        throw new Error('CHAIN_ID_REQUIRED_FOR_SIGNING');
      }
      const wallet = new Wallet(key, provider);
      if (wallet.address !== getAddress(await contract.writer())) {
        throw new Error('CHAIN_WRITER_MISMATCH');
      }
      return { provider, contract, address, id, instance, wallet };
    } catch (error) {
      provider.destroy();
      throw error;
    }
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 3000);
    this.timer.unref();
    void this.tick();
  }
  stop() {
    clearInterval(this.timer);
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    let sql: PoolClient | undefined;
    let chain: Chain | undefined;
    let locked = false;
    let row: AuditRecord | undefined;
    try {
      sql = await this.pool.connect();
      const lock = await sql.query('SELECT pg_try_advisory_lock($1) AS acquired', [WRITER_LOCK]);
      locked = lock.rows[0].acquired;
      if (!locked) return;
      chain = await this.connect(true);
      const { instance } = chain;
      const pending = await sql.query<AuditRecord>(
        'SELECT * FROM audit_records WHERE pending_chain_instance=$1 ORDER BY pending_at,id LIMIT 1',
        [instance],
      );
      // A submitted nonce must be resolved before reserving another one.
      row = pending.rows[0];
      if (row && row.retry_at.getTime() > Date.now()) return;
      if (!row) {
        row = (
          await sql.query<AuditRecord>(
            `SELECT * FROM audit_records
           WHERE (tx_hash IS NULL OR chain_instance IS DISTINCT FROM $1) AND retry_at<=now()
           ORDER BY (tx_hash IS NOT NULL),version,id LIMIT 1`,
            [instance],
          )
        ).rows[0];
        if (!row) return;
        row = await this.prepare(sql, chain, row);
      }
      await this.confirm(sql, chain, row);
    } catch {
      if (sql && row) await this.retry(sql, row.id, false).catch(() => {});
    } finally {
      chain?.provider.destroy();
      if (sql) {
        let discardConnection = false;
        try {
          if (locked) await sql.query('SELECT pg_advisory_unlock($1)', [WRITER_LOCK]);
        } catch {
          discardConnection = true;
        }
        sql.release(discardConnection);
      }
      this.busy = false;
    }
  }
  private async prepare(sql: PoolClient, chain: Chain, row: AuditRecord) {
    const { contract, instance, wallet } = chain;
    if (!wallet) throw new Error('CHAIN_WRITER_KEY_REQUIRED');
    const call = await contract.anchor.populateTransaction(row.reference, row.commitment);
    const raw = await wallet.signTransaction(await wallet.populateTransaction(call));
    const hash = Transaction.from(raw).hash;
    if (!hash) throw new Error('TRANSACTION_NOT_SIGNED');
    // Commit the signed bytes first. A crash or an ambiguous RPC error can only replay this hash.
    const saved = await sql.query<AuditRecord>(
      `UPDATE audit_records SET pending_tx_hash=$2,pending_signed_tx=$3,
       pending_chain_instance=$4,pending_at=now(),retry_at=now()
       WHERE id=$1 RETURNING *`,
      [row.id, hash, raw, instance],
    );
    return saved.rows[0];
  }
  private async confirm(sql: PoolClient, chain: Chain, row: AuditRecord) {
    const { provider, contract, instance, address, id, wallet } = chain;
    const raw = row.pending_signed_tx;
    const hash = row.pending_tx_hash;
    if (!raw || !hash || row.pending_chain_instance !== instance) {
      throw new Error('MISSING_PENDING_TRANSACTION');
    }
    const tx = Transaction.from(raw);
    if (
      tx.hash !== hash ||
      tx.chainId !== id ||
      tx.from !== wallet?.address ||
      tx.to !== address ||
      tx.value !== 0n ||
      tx.data !== contract.interface.encodeFunctionData('anchor', [row.reference, row.commitment])
    ) {
      throw new Error('PENDING_TRANSACTION_MISMATCH');
    }
    let receipt = await provider.getTransactionReceipt(hash);
    if (!receipt) {
      if (!(await provider.getTransaction(hash))) {
        // The node may already know the transaction after a dropped response. Keep the signed bytes.
        await provider.broadcastTransaction(raw);
      }
      receipt = await provider.getTransactionReceipt(hash);
    }
    if (!receipt) return;
    if (receipt.status === 0) {
      await this.retry(sql, row.id, true);
      return;
    }
    if (
      receipt.status !== 1 ||
      receipt.to !== address ||
      receipt.from !== tx.from ||
      (await contract.commitments(row.reference)) !== row.commitment
    ) {
      throw new Error('ANCHOR_RECEIPT_MISMATCH');
    }
    await sql.query(
      `UPDATE audit_records SET tx_hash=$2,chain_instance=$3,anchored_at=now(),
       pending_tx_hash=NULL,pending_signed_tx=NULL,pending_chain_instance=NULL,pending_at=NULL,
       retry_at=now(),attempts=0 WHERE id=$1 AND pending_tx_hash=$2`,
      [row.id, hash, instance],
    );
  }
  private async retry(sql: PoolClient, id: string, revert: boolean) {
    await sql.query(
      `UPDATE audit_records SET attempts=attempts+1,
       retry_at=now()+LEAST(180,3*power(2,LEAST(attempts,6)))*interval '1 second',
       pending_tx_hash=CASE WHEN $2 THEN NULL ELSE pending_tx_hash END,
       pending_signed_tx=CASE WHEN $2 THEN NULL ELSE pending_signed_tx END,
       pending_chain_instance=CASE WHEN $2 THEN NULL ELSE pending_chain_instance END,
       pending_at=CASE WHEN $2 THEN NULL ELSE pending_at END WHERE id=$1`,
      [id, revert],
    );
  }
  async verify(owner: string, id: string) {
    const row = await this.pool.query(
      `SELECT ${columns} FROM incidents WHERE id=$1 AND owner_ref=$2`,
      [id, owner],
    );
    if (!row.rowCount) throw new Problem(404, 'REPORT_NOT_FOUND');
    const current = incident(row.rows[0]);
    const records = await this.pool.query(
      `SELECT version,salt,reference,payload,tx_hash,chain_instance,anchored_at,
       pending_tx_hash,pending_chain_instance,pending_at FROM audit_records WHERE incident_id=$1 ORDER BY version`,
      [id],
    );
    const result = [];
    const chain = records.rowCount ? await this.connect().catch(() => undefined) : undefined;
    try {
      for (const r of records.rows) {
        let status = chain ? 'PENDING' : 'UNAVAILABLE';
        if (chain && r.tx_hash) {
          status = 'NETWORK_RESET';
          if (r.chain_instance === chain.instance) {
            const payload = r.version === current.version ? current : r.payload;
            try {
              const onChain = await chain.contract.commitments(r.reference);
              status = onChain === commitment(r.salt, payload) ? 'VERIFIED' : 'MISMATCH';
            } catch {
              status = 'UNAVAILABLE';
            }
          }
        }
        const pending = chain && r.pending_chain_instance === chain.instance;
        result.push({
          version: r.version,
          status,
          transactionHash: r.tx_hash,
          anchoredAt: r.anchored_at,
          pendingTransactionHash: pending ? r.pending_tx_hash : null,
          pendingSince: pending ? r.pending_at : null,
        });
      }
    } finally {
      chain?.provider.destroy();
    }
    const chainId = chain ? Number(chain.id) : null;
    return {
      incidentId: id,
      versions: result,
      scope: 'RECORD_INTEGRITY_ONLY',
      chainId,
      contractAddress: chain?.address ?? null,
      network:
        chainId === 11155111
          ? 'Ethereum Sepolia'
          : chainId === 31337
            ? 'Hardhat local'
            : 'Unknown network',
      developmentNetwork: chainId !== 1,
    };
  }
}
