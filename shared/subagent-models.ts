/**
 * The closed set of models and efforts a `spawn_agent` child may be launched
 * with, shared by the server (`server/lib/subagent-launch.ts`, which validates
 * a call against it) and the client (the `taskSubagentModel` setting's Select,
 * which must offer exactly what the server will accept).
 */
export const SUBAGENT_MODELS = ["inherit", "sonnet", "opus", "fable", "haiku"] as const;
export const SUBAGENT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const PLAIN_SUBAGENT_MODEL = "claude-sonnet-5-5";
