import type { StepLike } from '../../src/runner/deps.js';

export interface StubStep extends StepLike {
  ran: string[];
  sleeps: { name: string; ms: number }[];
}

// Invokes step functions directly — the Inngest handlers get tested without a
// dev server (CI stays hermetic).
export function stubStep(): StubStep {
  const ran: string[] = [];
  const sleeps: { name: string; ms: number }[] = [];
  return {
    ran,
    sleeps,
    run: async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      ran.push(name);
      return fn();
    },
    sleep: (name: string, ms: number): Promise<void> => {
      sleeps.push({ name, ms });
      return Promise.resolve();
    },
  };
}
