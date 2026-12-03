import { LocalAssistant, assistantFallback } from './local-assistant';

const assistant = new LocalAssistant();
process.on('disconnect', () => process.exit(0));

async function main() {
  await assistant.load();
  process.on('message', (question: unknown) => {
    if (typeof question !== 'string') return;
    void assistant
      .choose(question)
      .catch(() => assistantFallback(question))
      .then((selection) => {
        if (process.connected) process.send?.(selection);
      });
  });
  process.send?.('READY');
}

void main().catch(() => process.exit(1));
