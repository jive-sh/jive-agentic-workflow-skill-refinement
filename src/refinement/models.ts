import type { ModelGroups } from "@jive-sh/workflow-platform";

const writer = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const;
export const resources = {
  writer1: writer,
  writer2: writer,
  writer3: writer,
  writer4: writer,
  jev: { provider: "classifier", type: "classifier", permissions: ["classify"] },
  /** The repository whose top-level folders are the synced skills: read each run, and written one commit at a time. */
  skills: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
} as const;

// Preserve slots even when a machine has only a subset of the subscriptions.
const opus = "claude-opus-5-5";
export const modelGroups = {
  drafting: {
    kind: "agent",
    title: "Skill writers",
    choices: [
      { resource: "writer1", model: opus },
      { resource: "writer2", model: opus },
      { resource: "writer3", model: opus },
      { resource: "writer4", model: "gpt-6.2-sol" },
    ],
  },
  checking: {
    kind: "decision",
    title: "Skill classifier",
    choices: [{ resource: "jev", model: "jev-latest" }],
  },
} as const satisfies ModelGroups<typeof resources>;
