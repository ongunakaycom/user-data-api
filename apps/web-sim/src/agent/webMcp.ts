export interface SimulationController {
  getManifest: () => unknown;
  loadScenario: (scenarioId: string) => Promise<unknown>;
  setPlaybackStep: (stepIndex: number) => unknown;
  getCurrentSnapshot: () => unknown;
}

interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

declare global {
  interface Navigator {
    modelContext?: {
      registerTool: (tool: WebMcpTool) => void;
      unregisterTool: (name: string) => void;
    };
  }
}

export function registerSimWebMcpTools(ctrl: SimulationController): void {
  if (typeof navigator === 'undefined' || !('modelContext' in navigator)) {
    return;
  }

  const tools: WebMcpTool[] = [
    {
      name: 'list_telemetry_scenarios',
      description: 'Return the deterministic telemetry replay manifest (scenarios, storm phases, and bounds).',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({
        content: [{ type: 'text', text: JSON.stringify(ctrl.getManifest()) }],
      }),
    },
    {
      name: 'select_telemetry_scenario',
      description: 'Switch active simulation scenario (e.g. black-friday-webhooks or telemetry-fleet-reconnect).',
      inputSchema: {
        type: 'object',
        properties: {
          scenarioId: {
            type: 'string',
            enum: ['black-friday-webhooks', 'telemetry-fleet-reconnect'],
          },
        },
        required: ['scenarioId'],
      },
      execute: async ({ scenarioId }) => {
        const summary = await ctrl.loadScenario(String(scenarioId));
        return { content: [{ type: 'text', text: JSON.stringify(summary) }] };
      },
    },
    {
      name: 'inspect_pipeline_step',
      description: 'Seek to a deterministic timeline step index and return edge-rust + api-ts metrics (dedup_ratio, rss_bytes, queue_depth, dlq count, HTTP status breakdown).',
      inputSchema: {
        type: 'object',
        properties: {
          stepIndex: { type: 'integer', minimum: 0 },
        },
        required: ['stepIndex'],
      },
      execute: async ({ stepIndex }) => {
        const snapshot = ctrl.setPlaybackStep(Number(stepIndex));
        return { content: [{ type: 'text', text: JSON.stringify(snapshot) }] };
      },
    },
  ];

  for (const tool of tools) {
    navigator.modelContext?.registerTool(tool);
  }
}
