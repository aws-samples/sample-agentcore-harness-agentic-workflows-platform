/**
 * A task's (or an agent's) recorded tool calls, with a warning when a
 * dynamic or catalog agent called tools outside its advisory tools list
 * (D-37). Without a tools list (system agents) only the counts show.
 */
import Box from '@cloudscape-design/components/box';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import type { ToolCallCount } from '../api';
import { toolAdherence, toolCallsLabel } from '../toolCalls';

interface ToolCallsSummaryProps {
  toolCalls: ToolCallCount[] | undefined;
  /** The agent's tools list; undefined skips the adherence check. */
  toolsList: string[] | undefined;
}

export default function ToolCallsSummary({ toolCalls, toolsList }: ToolCallsSummaryProps) {
  const adherence = toolAdherence(toolCalls, toolsList);
  return (
    <>
      <span className="break-anywhere">{toolCallsLabel(toolCalls)}</span>
      {adherence.kind === 'outside' && (
        <Box variant="small">
          <StatusIndicator type="warning">
            Outside its tools list: {adherence.tools.join(', ')}
          </StatusIndicator>
        </Box>
      )}
      {adherence.kind === 'within' && (
        <Box variant="small" color="text-body-secondary">
          Within its tools list
        </Box>
      )}
    </>
  );
}
