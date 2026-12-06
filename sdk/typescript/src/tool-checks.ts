import type { ChatCompletionInput, ChatFunctionCall } from "./compatible-chat.js";

export type ChatToolCheckSuite = Required<Pick<ChatCompletionInput, "tools">>
  & Pick<ChatCompletionInput, "tool_choice" | "parallel_tool_calls">
  & { cases: { tool_calls: ChatFunctionCall[]; expected_tools?: string[];
    argument_checks?: { call_index: number; pointer: string; equals: string | number | boolean | null }[];
  }[] };

export type ChatToolCheckStatus = "passed" | "failed" | "inconclusive";

export type ChatToolCheckReport = {
  cases: {
    status: ChatToolCheckStatus;
    /** Where present, call_index is the zero-based position in tool_calls. */
    issues: { code: string; call_index?: number; assertion_index?: number }[];
  }[];
};
