import type { CommandRunner } from "../exec.ts";
import type { AgentAdapter, AgentName } from "../types.ts";
import {
  AgyRemoteAdapter,
  AgyTmuxDriver,
  detectTrustPrompt,
  parseAgyLog,
  isSafeTmuxVersion,
  type AgyAdapterOptions,
  type AgyDriver,
  type ParsedAgyLog,
} from "./agy.ts";
import {
  ClaudeCloudAdapter,
  RECOMMENDED_CLAUDE_VERSION,
  extractClaudeSession,
  extractDoneSha,
  parseClaudeAttachTarget,
  parseFollowupJson,
  type ClaudeAdapterOptions,
} from "./claude.ts";
import {
  CodexCloudAdapter,
  RECOMMENDED_CODEX_VERSION,
  parseCodexJsonl,
  type CodexAdapterOptions,
  type ParsedCodexJsonl,
} from "./codex.ts";

export {
  AgyRemoteAdapter,
  AgyTmuxDriver,
  ClaudeCloudAdapter,
  CodexCloudAdapter,
  RECOMMENDED_CLAUDE_VERSION,
  parseClaudeAttachTarget,
  RECOMMENDED_CODEX_VERSION,
  detectTrustPrompt,
  extractClaudeSession,
  extractDoneSha,
  parseAgyLog,
  parseFollowupJson,
  isSafeTmuxVersion,
  parseCodexJsonl,
};

export type {
  AgyAdapterOptions,
  AgyDriver,
  ClaudeAdapterOptions,
  CodexAdapterOptions,
  ParsedAgyLog,
  ParsedCodexJsonl,
};

export interface AdapterRegistryOptions {
  claude?: ClaudeAdapterOptions;
  codex?: CodexAdapterOptions;
  agy?: AgyAdapterOptions;
}

export function createAdapterRegistry(
  runner: CommandRunner,
  options: AdapterRegistryOptions = {}
): Record<AgentName, AgentAdapter> {
  return {
    claude: new ClaudeCloudAdapter(runner, options.claude),
    codex: new CodexCloudAdapter(runner, options.codex),
    agy: new AgyRemoteAdapter(runner, options.agy),
  };
}
