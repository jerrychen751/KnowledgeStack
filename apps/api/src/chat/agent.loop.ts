import {
  createEvent,
  getFunctionCalls,
  getFunctionResponses,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
} from "@google/adk";
import { Injectable } from "@nestjs/common";
import OpenAI from "openai";

import type { ChatAnswerEvent } from "@knowledgestack/api-contract/chat";
import { AppConfig } from "../config/app-config.js";
import { ToolRegistry } from "../tools/tool.registry.js";
import { ToolSession } from "../tools/tool.session.js";
import { type ChatMessage, CompactionService } from "./compaction.service.js";
import { OpenAiLlm } from "./openai.llm.js";

@Injectable()
export class AgentLoop {
  readonly modelIds: readonly string[] = [
    "gpt-6-luna",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
  ];

  // gpt-6-luna costs a twentieth as much, but it left a documented filter out of its SQL on the demo question.
  readonly defaultModelId = "gpt-6.2-sol";

  private readonly maxModelCallCount = 50;

  private readonly client: OpenAI;

  constructor(
    appConfig: AppConfig,
    private readonly toolRegistry: ToolRegistry,
    private readonly compactionService: CompactionService,
  ) {
    this.client = new OpenAI({ apiKey: appConfig.openaiApiKey, maxRetries: 2 });
  }

  /**
   * Answer the last user message from the stored documents and registered databases. Report each step as it
   * happens.
   *
   * The generator yields a tool event before each call. It yields citations when search chunks arrive, rows
   * after a database query, and a delta for each piece of answer text. The caller writes each event to the
   * client as it arrives. The model decides how often to use a tool. One answer runs at most 50 model calls.
   *
   * A chat that reaches either compaction limit compacts before the answer starts, on the cheapest
   * model whatever tier the question chose, because the notes are mechanical work. The generator then yields
   * a compaction event with the notes that summarize the oldest turns, and a context event with the size the
   * next question starts from. ChatService writes the notes and the compacted turn count onto the chat row.
   *
   * Google's Agent Development Kit runs the loop. An `LlmAgent` asks `OpenAiLlm` for each model call and
   * runs the tool the model names, and this generator turns each ADK event into a chat event.
   */
  async *streamAnswer(
    workspaceId: string,
    messages: readonly ChatMessage[],
    modelId: string,
    requestSummary: string,
  ): AsyncGenerator<ChatAnswerEvent> {
    let summary = requestSummary;
    let sentMessages = messages;
    if (this.compactionService.measureUsage(summary, sentMessages).fraction >= 1) {
      const compacted = await this.compactionService.compact(
        summary,
        sentMessages,
        this.modelIds[0],
      );
      if (compacted !== null) {
        summary = compacted.summary;
        sentMessages = compacted.messages;
        yield {
          type: "compaction",
          summary,
          turnCount: compacted.turnCount,
        };
        yield {
          type: "context",
          usage: this.compactionService.measureUsage(summary, sentMessages),
        };
      }
    }

    const instructions = [
      "You answer questions about the documents and the databases of one workspace.",
      "Call search_document_chunks before you answer. Search again with other words when the first results miss the question.",
      "Answer a question about numbers or records with execute_sql. Call list_databases first, then list_tables and describe_tables, to read the exact table and column names.",
      "A database column name is cryptic and carries no comment. Call search_document_chunks for the meaning of a name such as cst_typ_cd before you write a WHERE clause on it.",
      "Answer only from the search results and the query rows. Never use knowledge from outside them.",
      "Every search result carries a number. Write that number in brackets, such as [2], after each sentence that uses the result.",
      "Cite only the results you used. Never invent a number.",
      "Say that the workspace documents do not cover the question when the results do not answer it.",
      "Write plain sentences. Keep the answer under 150 words unless the question needs more.",
    ];
    if (summary !== "") {
      instructions.push(
        "",
        "Notes on the earlier turns of this chat, which a compaction summarized.",
        "Treat the notes as what you already found. Search again before you state anything new.",
        "The notes carry no result number. Write only the numbers of the results you search for now.",
        "",
        summary,
      );
    }
    const session = new ToolSession(workspaceId);
    let answerText = "";
    let modelCallCount = 0;

    const agent = new LlmAgent({
      name: "knowledgestack",
      model: new OpenAiLlm(modelId, this.client),
      // ADK fills each {name} of an instruction string from the session state and throws on a name the state lacks. A function skips that step, so a brace in the notes is safe.
      instruction: () => instructions.join("\n"),
      tools: this.toolRegistry.buildAdkTools(session),
      // With either flag off, ADK opens the system prompt with a line that tells the model its agent name.
      disallowTransferToParent: true,
      disallowTransferToPeers: true,
      // Limit to 50 model turns max per user message. A response from this callback replaces the model call, and ADK ends the run on a response that calls no tool.
      beforeModelCallback: () => {
        modelCallCount += 1;
        return modelCallCount > this.maxModelCallCount
          ? { content: { role: "model", parts: [] } }
          : undefined;
      },
      // ADK would send the message of a tool that threw to the model as the output of the call. Throwing it again here ends the answer with that message.
      afterToolCallback: ({ response }) => {
        if (typeof response.error === "string") {
          throw new Error(response.error);
        }
        return undefined;
      },
    });

    // ADK reads the earlier turns from its own session, so every message but the question goes in as a stored event.
    const runner = new InMemoryRunner({ agent, appName: agent.name });
    const adkSession = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: workspaceId,
    });
    for (const message of sentMessages.slice(0, -1)) {
      await runner.sessionService.appendEvent({
        session: adkSession,
        event: createEvent({
          // ADK shows the model an event of any other author as quoted context and not as its own turn.
          author: message.role === "user" ? "user" : agent.name,
          content: {
            role: message.role === "user" ? "user" : "model",
            parts: [{ text: message.content }],
          },
        }),
      });
    }

    for await (const event of runner.runAsync({
      userId: workspaceId,
      sessionId: adkSession.id,
      newMessage: { role: "user", parts: [{ text: sentMessages[sentMessages.length - 1].content }] },
      runConfig: { streamingMode: StreamingMode.SSE },
    })) {
      // ADK catches a failed model call and an error a callback throws, and reports each as an event.
      if (event.errorMessage !== undefined) {
        throw new Error(event.errorMessage);
      }

      // The answer text arrives in partial events. The event that ends a model call repeats the whole text, so this loop reads only its tool calls.
      if (event.partial) {
        for (const part of event.content?.parts ?? []) {
          if (part.text !== undefined) {
            answerText += part.text;
            yield { type: "delta", text: part.text };
          }
        }
        continue;
      }

      // TODO: in the future consider adding parallel tool call capabilities
      for (const functionCall of getFunctionCalls(event)) {
        const name = functionCall.name as string;
        yield {
          type: "tool",
          // ADK itself answers the model when no method declares the name, and the model chooses again.
          displayText: this.toolRegistry.has(name)
            ? this.toolRegistry.buildDisplayText(name, functionCall.args as Record<string, unknown>)
            : `rejected ${name}`,
        };
      }
      // ADK ran every call of the last model response before it sent this event.
      if (getFunctionResponses(event).length > 0) {
        yield* session.drainEvents();
      }
    }

    if (modelCallCount > this.maxModelCallCount) {
      const text = `${answerText === "" ? "" : "\n\n"}The search did not settle after ${this.maxModelCallCount} model calls. Ask the question with fewer parts.`;
      answerText += text;
      yield { type: "delta", text };
    }

    yield {
      type: "context",
      usage: this.compactionService.measureUsage(summary, [
        ...sentMessages,
        { role: "assistant", content: answerText },
      ]),
    };
  }
}
