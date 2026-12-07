import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from "@google/adk";
import type OpenAI from "openai";

// ADK types a part with @google/genai, which is a dependency of ADK and not of this package.
type Part = NonNullable<NonNullable<LlmResponse["content"]>["parts"]>[number];

export class OpenAiLlm extends BaseLlm {
  constructor(
    model: string,
    private readonly client: OpenAI,
  ) {
    super({ model });
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    const input: OpenAI.Responses.ResponseInputItem[] = [];
    for (const content of llmRequest.contents) {
      for (const part of content.parts ?? []) {
        if (part.partMetadata?.outputItems !== undefined) {
          // A part this class built in an earlier model call goes back as the exact items OpenAI sent.
          input.push(...(part.partMetadata.outputItems as OpenAI.Responses.ResponseInputItem[]));
        } else if (part.functionResponse !== undefined) {
          const { id, response } = part.functionResponse;
          input.push({
            type: "function_call_output",
            call_id: id as string,
            // ADK wraps the text a tool returns as { result }, and answers an unknown tool name itself with { error }.
            output: typeof response?.result === "string" ? response.result : JSON.stringify(response),
          });
        } else if (part.text !== undefined) {
          input.push({
            role: content.role === "model" ? "assistant" : "user",
            content: part.text,
          });
        }
      }
    }

    // /v1/chat/completions rejects a function tool for every model of AgentLoop.modelIds unless the request turns reasoning off, so the call goes to /v1/responses.
    const response = await this.client.responses.create(
      {
        model: llmRequest.model ?? this.model,
        // store: false keeps the chat off the OpenAI account, so each call sends back every item of the calls before it, and the encrypted reasoning in those items carries the chain of thought.
        include: ["reasoning.encrypted_content"],
        input,
        instructions: llmRequest.config?.systemInstruction as string | undefined,
        store: false,
        stream: true,
        // Reads only parametersJsonSchema, which every tool of ToolRegistry declares. A tool that declares a genai Schema in `parameters` would reach OpenAI with no schema.
        tools: (llmRequest.config?.tools ?? [])
          .flatMap((tool) => ("functionDeclarations" in tool ? (tool.functionDeclarations ?? []) : []))
          .map((declaration): OpenAI.Responses.FunctionTool => ({
            type: "function",
            name: declaration.name as string,
            description: declaration.description,
            strict: true,
            parameters: declaration.parametersJsonSchema as Record<string, unknown>,
          })),
        truncation: "auto",
      },
      { signal: abortSignal },
    );

    const parts: Part[] = [];
    let outputItems: OpenAI.Responses.ResponseOutputItem[] = [];
    for await (const event of response) {
      if (event.type === "response.output_text.delta") {
        if (stream) {
          yield { content: { role: "model", parts: [{ text: event.delta }] }, partial: true };
        }
      } else if (event.type === "response.output_item.done") {
        // The request declares function tools and no hosted tool, so only a reasoning, message or function_call item can arrive.
        const { item } = event;
        outputItems.push(item);

        let part: Part | undefined;
        if (item.type === "function_call") {
          // The model writes the arguments. A value that is no JSON object goes on as it is, so ToolRegistry.run answers it with a correction and no tool runs on it. Text that does not parse and a null go on as the text the model wrote, because ADK would run a null as {}.
          let args: unknown;
          try {
            args = JSON.parse(item.arguments) ?? item.arguments;
          } catch {
            args = item.arguments;
          }
          part = {
            functionCall: { id: item.call_id, name: item.name, args: args as Record<string, unknown> },
          };
        } else if (item.type === "message") {
          const text = item.content
            .map((content) => (content.type === "output_text" ? content.text : ""))
            .join("");
          // ADK drops a stored model turn whose first part is empty text, and the items of that turn with it.
          if (text !== "") {
            part = { text };
          }
        }

        // A reasoning item makes no part of its own, so it waits here and replays with the message or the call after it.
        if (part !== undefined) {
          parts.push({ ...part, partMetadata: { outputItems } });
          outputItems = [];
        }
      }
    }

    yield { content: { role: "model", parts } };
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error("OpenAiLlm opens no live connection.");
  }
}
