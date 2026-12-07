import { BaseTool, type RunAsyncToolRequest } from "@google/adk";
import { Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { DiscoveryService, MetadataScanner } from "@nestjs/core";
import { z } from "zod";

import { ToolSession } from "./tool.session.js";

/**
 * The declaration a tool method carries.
 *
 * The model reads `name`, `description` and `parameters`, and `parameters` is a zod object schema such as
 * `z.object({ query: z.string() })`, which reaches the model as JSON Schema. The browser shows
 * the tool display text from `buildDisplayText` while the call runs, such as "searched pension rules".
 */
type ToolDefinition = {
  name: string;
  description: string;
  parameters: z.ZodObject;
  buildDisplayText(args: Record<string, unknown>): string;
};

/** Declare a method as a tool the chat agent may call. Its class must be a provider of a module the app imports, or ToolRegistry never finds the method. */
export const Tool = DiscoveryService.createDecorator<ToolDefinition>();

type RegisteredTool = {
  definition: ToolDefinition;
  run(session: ToolSession, args: Record<string, unknown>): Promise<string>;
};

class AdkTool extends BaseTool {
  constructor(
    private readonly toolRegistry: ToolRegistry,
    private readonly session: ToolSession,
    private readonly definition: ToolDefinition,
  ) {
    super({ name: definition.name, description: definition.description });
  }

  // The JSON Schema goes out whole. ADK's FunctionTool would declare a genai Schema instead and drop additionalProperties from it, which a strict OpenAI function tool requires.
  override _getDeclaration() {
    return {
      name: this.name,
      description: this.description,
      parametersJsonSchema: z.toJSONSchema(this.definition.parameters),
    };
  }

  runAsync({ args }: RunAsyncToolRequest): Promise<string> {
    return this.toolRegistry.run(this.session, this.name, args);
  }
}

/**
 * Every tool the chat agent may call, read once at startup from the @Tool methods of the providers.
 *
 * AgentLoop gives the ADK agent the tools of `buildAdkTools`, and each one calls `run` when the model
 * names it. An MCP server reports the same declarations and reaches the same methods.
 */
@Injectable()
export class ToolRegistry implements OnModuleInit {
  private readonly byName = new Map<string, RegisteredTool>();

  /** Every tool name the model may call, in registration order. */
  get names(): string[] {
    return [...this.byName.keys()];
  }

  /** Every tool declaration, in registration order. */
  get definitions(): ToolDefinition[] {
    return [...this.byName.values()].map((tool) => tool.definition);
  }

  /** Whether a method declares this tool. The model can name a tool that no method declares. */
  has(name: string): boolean {
    return this.byName.has(name);
  }

  constructor(
    private readonly discoveryService: DiscoveryService,
    private readonly metadataScanner: MetadataScanner,
  ) {}

  onModuleInit(): void {
    // Walk through each method of each provider registered in any active module of the running app to register all tools, which are methods annotated with @Tool decorator
    for (const wrapper of this.discoveryService.getProviders()) {
      const instance = wrapper.instance as Record<string, unknown> | null | undefined;
      if (instance === null || typeof instance !== "object") {
        continue;
      }

      const prototype = Object.getPrototypeOf(instance) as object | null;
      for (const methodName of this.metadataScanner.getAllMethodNames(prototype)) {
        const definition = this.discoveryService.getMetadataByDecorator(Tool, wrapper, methodName);
        if (definition === undefined) {
          continue;
        }
        if (this.byName.has(definition.name)) {
          throw new Error(`Two methods declare the tool ${definition.name}.`);
        }

        const method = instance[methodName] as RegisteredTool["run"];
        this.byName.set(definition.name, { definition, run: method.bind(instance) });
      }
    }

    Logger.log(`Registered tools: ${this.names.join(", ")}`, ToolRegistry.name);
  }

  /**
   * Build the tool display text the browser shows while one call runs. Call `has` first.
   *
   * A callback fault returns a readable tool name. A fault in the tool display text must not stop the answer.
   */
  buildDisplayText(name: string, args: Record<string, unknown>): string {
    const { definition } = this.read(name);
    try {
      return definition.buildDisplayText(args);
    } catch (error) {
      Logger.warn(
        `The tool ${name} could not build its display text: ${String(error)}`,
        ToolRegistry.name,
      );
    }

    return name.replaceAll("_", " ");
  }

  // Each tool holds the session of one answer, so the workspace of a call never comes from what the model wrote.
  buildAdkTools(session: ToolSession): BaseTool[] {
    return this.definitions.map((definition) => new AdkTool(this, session, definition));
  }

  /**
   * Run one call and return the text the model reads back. The name must be one of `names`. A tool that
   * draws something beside the answer emits its frames on the session, so the caller must drain the
   * session after this call returns.
   */
  async run(session: ToolSession, name: string, args: unknown): Promise<string> {
    const tool = this.read(name);
    // Checks the arguments a model or an MCP client wrote against the schema of the tool. A fault goes back as the text of the call, so the writer can send a better call.
    const parsed = tool.definition.parameters.safeParse(args);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      // The path names the faulty argument, such as `tables.1` for the second table name, and is empty when the arguments are no object.
      const argument = issue.path.length === 0 ? "" : `${issue.path.join(".")}: `;
      return `The arguments of ${name} are wrong. ${argument}${issue.message}. Call ${name} again.`;
    }

    return tool.run(session, parsed.data);
  }

  private read(name: string): RegisteredTool {
    const tool = this.byName.get(name);
    if (tool === undefined) {
      throw new Error(`No method declares the tool ${name}.`);
    }

    return tool;
  }
}
