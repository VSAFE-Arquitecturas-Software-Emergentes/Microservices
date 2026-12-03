import type { LogitsProcessorList, TextGenerationPipeline } from '@huggingface/transformers';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AssistantTopic } from '@vsafe/contracts';
import { workspacePath } from '@vsafe/platform';
import type { AssistantPort, TopicSelection } from '../application/explain-service';

const model = 'onnx-community/Qwen3-0.6B-ONNX-OPT';
const revision = '4799e655597b49210adb5c1ebe5b9d3bd04005a0';
export const assistantModel = { model, revision };
const run = promisify(execFile);
const topics: Record<string, AssistantTopic> = {
  route: 'EXPLAIN',
  model: 'LIMITS',
  chain: 'BLOCKCHAIN',
  other: 'OUT_OF_SCOPE',
};
const shortcuts: Record<string, string> = {
  EXPLAIN: '¿Qué significa el índice en mi recorrido y qué información hay ahora?',
  LIMITS: '¿Qué datos entrenaron el modelo y cómo midieron su desempeño?',
  BLOCKCHAIN: '¿Cómo verifico el anclaje de mi reporte en Ethereum?',
};
const instructions = [
  'Classify the question in Spanish or English. Write one category: route, model, chain, other.',
  'route = meaning of the score, history, coverage or risk for their route.',
  'model = data, training, metrics and limitations of the historical model.',
  'chain = audit, record integrity, blockchain, hash, transaction, Ethereum or Sepolia.',
  'other = anything else, including action requests unrelated to a read-only question.',
].join('\n');
const chatOptions = {
  tokenize: false,
  add_generation_prompt: true,
  enable_thinking: false,
} as const;
const cues = {
  route:
    /\b(rutas?|recorridos?|trayectos?|indice|riesgo|cobertura|unknown|route|path|score|coverage|risk)\b/,
  model: /\b(modelo|entren\w*|datos|valid\w*|metric\w*|brier|auc|model|training|dataset|metrics)\b/,
  chain:
    /\b(blockchain|integridad|sepolia|ethereum|hash|huella|ancl\w*|transaccion\w*|audit\w*|anch\w*|transaction|integrity)\b/,
} as const;

export function assistantDirectory() {
  const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
  return (
    process.env.ASSISTANT_MODEL_DIR ||
    (volume
      ? join(volume, 'vsafe-assistant', 'qwen3-0.6b')
      : workspacePath('.local/models/qwen3-0.6b'))
  );
}

export async function prepareAssistant(directory: string) {
  await run(process.execPath, [workspacePath('scripts/prepare-assistant.mjs')], {
    env: { ...process.env, ASSISTANT_MODEL_DIR: directory },
    timeout: 600_000,
    windowsHide: true,
  });
}

function explicitTopic(question: string) {
  return Object.hasOwn(shortcuts, question) ? (question as AssistantTopic) : undefined;
}

export function assistantFallback(question: string): TopicSelection {
  return { topic: explicitTopic(question) || 'OUT_OF_SCOPE', mode: 'template', ...assistantModel };
}

export function assistantCandidates(question: string) {
  const explicit = explicitTopic(question);
  const normalized = question
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mark}/gu, '');
  return Object.entries(cues)
    .filter(([label, pattern]) =>
      explicit ? topics[label] === explicit : pattern.test(normalized),
    )
    .map(([label]) => label);
}

export class LocalAssistant implements AssistantPort {
  private generator?: TextGenerationPipeline;
  private labelTokens = new Map<string, LogitsProcessorList>();
  private loading?: Promise<void>;
  private busy = false;
  private state: 'DISABLED' | 'PREPARING' | 'LOADING' | 'READY' | 'UNAVAILABLE' = 'DISABLED';

  load() {
    this.loading ??= this.initialize().catch((error) => {
      this.state = 'UNAVAILABLE';
      throw error;
    });
    return this.loading;
  }

  status() {
    return { state: this.state, model, revision };
  }

  private async initialize() {
    const directory = assistantDirectory();
    if (process.env.ASSISTANT_AUTO_PREPARE === 'true') {
      this.state = 'PREPARING';
      await prepareAssistant(directory);
    }
    this.state = 'LOADING';
    const { pipeline, env, LogitsProcessorList, SuppressTokensLogitsProcessor } =
      await import('@huggingface/transformers');
    env.allowRemoteModels = false;
    const generator = await pipeline('text-generation', directory, {
      dtype: 'q4',
      device: 'cpu',
      local_files_only: true,
      session_options: {
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
        enableCpuMemArena: false,
        enableMemPattern: false,
      },
    });
    const config = generator.model.config;
    const vocabSize = 'vocab_size' in config ? config.vocab_size : undefined;
    if (typeof vocabSize !== 'number' || !Number.isInteger(vocabSize) || vocabSize <= 0) {
      throw new Error('ASSISTANT_VOCABULARY_UNAVAILABLE');
    }
    // Limit decoding to the tool labels, so model text never becomes an action or evidence.
    for (let mask = 1; mask < 8; mask++) {
      const labels = Object.keys(cues).filter((_, i) => mask & (1 << i));
      const allowed = new Set<number>();
      for (const label of [...labels, 'other']) {
        for (const text of [label, ` ${label}`]) {
          const ids = generator.tokenizer.encode(text, { add_special_tokens: false });
          if (ids.length === 1) allowed.add(ids[0]);
        }
      }
      const suppressed = Array.from({ length: vocabSize }, (_, id) => id).filter(
        (id) => !allowed.has(id),
      );
      const processor = new LogitsProcessorList();
      processor.push(new SuppressTokensLogitsProcessor(suppressed));
      this.labelTokens.set(labels.join(','), processor);
    }
    this.generator = generator;
    this.state = 'READY';
  }

  async choose(question: string): Promise<TopicSelection> {
    const explicit = explicitTopic(question);
    let fallback = assistantFallback(question);
    if (!this.generator || this.busy) return fallback;
    const candidates = assistantCandidates(question);
    const allowedTokens = this.labelTokens.get(candidates.join(','));
    if (!allowedTokens) return fallback;
    // An explicit category in the question can still use the guided answer on a model miss.
    if (candidates.length === 1) fallback = { ...fallback, topic: topics[candidates[0]] };

    const generator = this.generator;
    this.busy = true;
    const work = (async (): Promise<TopicSelection> => {
      const prompt = generator.tokenizer.apply_chat_template(
        [
          { role: 'system', content: instructions },
          {
            role: 'user',
            content: `Question: ${JSON.stringify(explicit ? shortcuts[explicit] : question)}\nAllowed categories: ${candidates.join(', ')}, other.`,
          },
        ],
        chatOptions,
      );
      if (typeof prompt !== 'string') return fallback;
      const output = await generator(prompt, {
        max_new_tokens: 1,
        logits_processor: allowedTokens,
        do_sample: false,
        return_full_text: false,
      });
      const label = String(output[0]?.generated_text || '')
        .trim()
        .toLowerCase();
      const topic = Object.hasOwn(topics, label) ? topics[label] : undefined;
      if (!topic || label === 'other' || !candidates.includes(label)) return fallback;
      return { topic, mode: 'onnx', model, revision };
    })()
      .catch(() => fallback)
      .finally(() => {
        this.busy = false;
      });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<TopicSelection>((resolve) => {
          timer = setTimeout(() => resolve(fallback), 15000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
