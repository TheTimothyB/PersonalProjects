import { modules } from './index';
import { defineTool, type HubModule } from './types';

/** The hub describing itself: the first thing to call to check a connection works. */
export const hub: HubModule = {
  name: 'hub',
  description: 'About the hub itself',
  tools: [
    defineTool({
      name: 'status',
      description: 'Check that the hub is connected, and list the modules and tools it currently offers.',
      input: {},
      readOnly: true,
      async run() {
        const list = modules.map((m) => ({
          module: m.name,
          description: m.description,
          tools: m.tools.map((t) => `${m.name}_${t.name}`),
        }));
        return JSON.stringify({ status: 'connected', time: new Date().toISOString(), modules: list }, null, 2);
      },
    }),
  ],
};
