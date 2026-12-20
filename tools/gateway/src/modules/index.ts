import { gmail } from './gmail';
import { hub } from './hub';
import type { HubModule } from './types';

/** Every module the hub serves. To add one, write src/modules/<name>.ts and list it here. */
export const modules: HubModule[] = [hub, gmail];
