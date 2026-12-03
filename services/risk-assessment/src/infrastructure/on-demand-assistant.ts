import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import type { AssistantPort, TopicSelection } from '../application/explain-service';
import {
  assistantCandidates,
  assistantDirectory,
  assistantFallback,
  assistantModel,
  prepareAssistant,
} from './local-assistant';

const inferenceTimeout = 15_000;

export class OnDemandAssistant implements AssistantPort {
  private child?: ChildProcess;
  private idle?: NodeJS.Timeout;
  private busy = false;
  private state: 'DISABLED' | 'PREPARING' | 'LOADING' | 'READY' | 'UNAVAILABLE' = 'DISABLED';

  constructor(private readonly idleMs: number) {}

  status() {
    return { state: this.state, ...assistantModel, inferenceActive: !!this.child?.connected };
  }

  async load() {
    try {
      if (process.env.ASSISTANT_AUTO_PREPARE === 'true') {
        this.state = 'PREPARING';
        await prepareAssistant(assistantDirectory());
      }
      this.state = 'LOADING';
      await this.startWorker();
      this.state = 'READY';
    } catch (error) {
      this.state = 'UNAVAILABLE';
      this.stop();
      throw error;
    } finally {
      this.releaseWhenIdle();
    }
  }

  async choose(question: string): Promise<TopicSelection> {
    const fallback = assistantFallback(question);
    if (this.state !== 'READY' || this.busy || !assistantCandidates(question).length)
      return fallback;

    this.busy = true;
    clearTimeout(this.idle);
    try {
      const signal = AbortSignal.timeout(inferenceTimeout);
      const child = this.child?.connected ? this.child : await this.startWorker(signal);
      const response = once(child, 'message', { signal });
      const send = new Promise<void>((resolve, reject) => {
        child.send(question, (error) => (error ? reject(error) : resolve()));
      });
      const [[selection]] = await Promise.all([response, send]);
      return selection as TopicSelection;
    } catch {
      this.stop();
      return fallback;
    } finally {
      this.busy = false;
      this.releaseWhenIdle();
    }
  }

  stop() {
    clearTimeout(this.idle);
    this.child?.kill();
    this.child = undefined;
  }

  private async startWorker(signal = AbortSignal.timeout(inferenceTimeout)) {
    const entry = __filename.endsWith('.ts') ? 'assistant-worker.ts' : 'assistant-worker.js';
    const child = fork(join(__dirname, entry), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, ASSISTANT_AUTO_PREPARE: 'false' },
    });
    this.child = child;
    const forget = () => {
      if (this.child === child) this.child = undefined;
    };
    child.once('exit', forget);
    child.on('error', forget);
    const [ready] = await once(child, 'message', { signal });
    if (ready !== 'READY') throw new Error('ASSISTANT_WORKER_UNAVAILABLE');
    return child;
  }

  private releaseWhenIdle() {
    if (!this.child?.connected) return;
    this.idle = setTimeout(() => this.stop(), this.idleMs);
    this.idle.unref();
  }
}
