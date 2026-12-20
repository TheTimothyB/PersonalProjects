import type { z } from 'zod';
import type { Env } from '../env';

export interface ToolContext {
  env: Env;
  /** The hub's own address, for pointing the owner at its pages. */
  origin: string;
}

/** A failure Claude should see and explain. Any other error is logged and reported without details. */
export class ToolError extends Error {}

export interface Tool<Shape extends z.ZodRawShape = z.ZodRawShape> {
  /** Without the module prefix: `search` in module `gmail` becomes `gmail_search`. */
  name: string;
  description: string;
  input: Shape;
  /** Claude uses this to decide how carefully to ask before running the tool. */
  readOnly: boolean;
  /** Returns the text Claude reads. */
  run(args: z.infer<z.ZodObject<Shape>>, ctx: ToolContext): Promise<string>;
}

export interface HubModule {
  /** Prefix for every tool in this module. Lowercase letters and digits. */
  name: string;
  description: string;
  tools: Tool[];
}

/** Keeps `args` typed from `input` while letting tools of different shapes share one list. */
export const defineTool = <Shape extends z.ZodRawShape>(tool: Tool<Shape>): Tool => tool as unknown as Tool;
